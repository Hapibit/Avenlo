import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { SkydiveRouter } from '../src/skydive-router.js'
import { classifySkydiveVoiceReflex } from '../src/skydive-reflex.js'
import { UtteranceLifecycleMachine } from '../src/utterance-lifecycle.js'
import type { ActiveUtterance, VoiceTurnTrace } from '../src/controller-helpers.js'

function makeUtterance(text: string): ActiveUtterance {
  const now = Date.now()
  return {
    id: 1,
    startedAt: now,
    text,
    dispatched: true,
    hasAsrFinal: true,
    hasToolDelegation: false,
    trace: { traceId: `trace-${text}`, turn: 1, createdAt: now, startedAt: now },
  }
}

describe('SkydiveRouter (2-route collapse: local_reflex vs agent)', () => {
  it('routes Route A reflexes directly with 0 LLM calls and emits route trace event', async () => {
    const hostCtx = new Context()
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: true }))
    const handleSkydivePlayControl = vi.fn(() => ({ handled: true, spokenAck: '已暂停。' }))
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey, handleSkydivePlayControl } as never)

    const routes: Array<{ route: string; reason: string }> = []
    const delegations: string[] = []
    const acks: string[] = []
    const recordReflexRequest = vi.fn()
    const recordReflexAck = vi.fn()
    const router = new SkydiveRouter({
      skydive: true,
      sessionId: 'sess-r2',
      hostCtx,
      sessionSignal: new AbortController().signal,
      lifecycle: new UtteranceLifecycleMachine(),
      isTerminated: () => false,
      isInputInactive: () => false,
      isAgentRunning: () => false,
      emitRoute: (_trace: VoiceTurnTrace, route, reason) => { routes.push({ route, reason }) },
      recordReflexRequest,
      recordReflexAck,
      speakAck: (_trace, ack) => { acks.push(ack) },
      dispatchDelegation: (_id, text) => { delegations.push(text) },
    })

    const up = '往上'
    router.dispatchVerifiedUtterance('u1', up, makeUtterance(up), classifySkydiveVoiceReflex(up))
    await vi.waitFor(() => { expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1) })
    expect(dispatchSkydiveReflexKey).toHaveBeenCalledWith('sess-r2', { kind: 'key', key: 'ArrowUp', label: '上', traceId: 'trace-往上' })
    expect(recordReflexRequest).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => { expect(recordReflexAck).toHaveBeenCalledTimes(1) })
    expect(delegations).toEqual([])
    expect(routes[0]).toEqual({ route: 'local_reflex', reason: 'key' })

    const stop = 'stop'
    router.dispatchVerifiedUtterance('u2', stop, makeUtterance(stop), classifySkydiveVoiceReflex(stop))
    await vi.waitFor(() => { expect(handleSkydivePlayControl).toHaveBeenCalledWith('sess-r2', 'stop') })
    expect(acks).toEqual(['已暂停。'])
    expect(delegations).toEqual([])
    expect(routes[1]).toEqual({ route: 'local_reflex', reason: 'play_control:stop' })

    await hostCtx.fiber.dispose()
  })

  it('routes all semantic/named-click commands to Route B (agent) and falls back cleanly on zero-input reflex denial', async () => {
    const hostCtx = new Context()
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: false, reason: 'no_control_consent' }))
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey } as never)

    const routes: Array<{ route: string; reason: string }> = []
    const delegations: string[] = []
    const uSemantic = makeUtterance('点击设置')
    const router = new SkydiveRouter({
      skydive: true,
      sessionId: 'sess-rb',
      hostCtx,
      sessionSignal: new AbortController().signal,
      lifecycle: new UtteranceLifecycleMachine(),
      isTerminated: () => false,
      isInputInactive: () => false,
      isAgentRunning: () => false,
      emitRoute: (_trace: VoiceTurnTrace, route, reason) => { routes.push({ route, reason }) },
      recordReflexRequest: () => {},
      recordReflexAck: () => {},
      speakAck: () => {},
      dispatchDelegation: (_id, text) => { delegations.push(text) },
    })

    // Named click classifies as a strictly-unique Route A reflex; pure semantic phrases go straight to Route B agent.
    expect(classifySkydiveVoiceReflex('点击设置')).toEqual({ kind: 'click', name: '设置', label: '设置' })
    router.dispatchVerifiedUtterance('u-sem', '帮我看看设置里有什么', uSemantic, undefined)
    expect(delegations).toEqual(['帮我看看设置里有什么'])
    expect(routes[0]).toEqual({ route: 'agent', reason: 'semantic_task' })

    // Explicit zero-input denial on Route A releases claim and falls back to Route B agent.
    router.dispatchVerifiedUtterance('u-fb', 'Esc', makeUtterance('Esc'), classifySkydiveVoiceReflex('Esc'))
    await vi.waitFor(() => { expect(delegations).toEqual(['帮我看看设置里有什么', 'Esc']) })
    expect(routes.slice(1)).toEqual([
      { route: 'local_reflex', reason: 'key' },
      { route: 'agent', reason: 'reflex_delegated' },
    ])

    await hostCtx.fiber.dispose()
  })

  it('drops session-owned reflex fallback once input becomes inactive during execution', async () => {
    const hostCtx = new Context()
    let inactive = false
    const dispatchSkydiveReflexKey = vi.fn(async () => {
      inactive = true
      return { handled: false, reason: 'no_control_consent' }
    })
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey } as never)
    const enqueueOwned = vi.fn()
    const router = new SkydiveRouter({
      skydive: true,
      sessionId: 'sess-inact',
      hostCtx,
      sessionSignal: new AbortController().signal,
      lifecycle: new UtteranceLifecycleMachine(),
      isTerminated: () => false,
      isInputInactive: () => inactive,
      isAgentRunning: () => false,
      emitRoute: () => {},
      recordReflexRequest: () => {},
      recordReflexAck: () => {},
      speakAck: () => {},
      dispatchDelegation: () => {},
    })
    router.dispatchSessionOwnedReflex({ kind: 'key', key: 'ArrowUp', label: '上' }, enqueueOwned, () => {})
    await vi.waitFor(() => { expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1) })
    await Promise.resolve()
    expect(enqueueOwned).not.toHaveBeenCalled()
    await hostCtx.fiber.dispose()
  })

  it('defers in-flight agent dispatch while another speech item is open, flushes on clear, and cancels on interruption', async () => {
    const hostCtx = new Context()
    let gate = Promise.withResolvers<undefined>()
    const captureSkydiveInitialFrame = vi.fn(async () => {
      await gate.promise
      return {
        attachment: {
          attachmentId: 'deferred-att-1',
          mediaType: 'image/jpeg' as const,
          bytes: 128,
          width: 1280,
          height: 720,
          name: 'frame.jpg',
        },
        target: 'screen' as const,
        width: 1280,
        height: 720,
      }
    })
    hostCtx.provide('avenloDesktopPulse', { captureSkydiveInitialFrame } as never)

    let openSpeechItem: string | undefined = 'u-noise'
    const dispatched: Array<{ id: string; text: string; attachmentId?: string }> = []
    const router = new SkydiveRouter({
      skydive: true,
      sessionId: 'sess-defer',
      hostCtx,
      sessionSignal: new AbortController().signal,
      lifecycle: new UtteranceLifecycleMachine(),
      isTerminated: () => false,
      isInputInactive: () => false,
      isAgentRunning: () => false,
      hasOpenSpeechOtherThan: id => openSpeechItem !== undefined && openSpeechItem !== id,
      emitRoute: () => {},
      recordReflexRequest: () => {},
      recordReflexAck: () => {},
      speakAck: () => {},
      dispatchDelegation: (id, text, _utterance, frame) => {
        dispatched.push({ id, text, ...(frame ? { attachmentId: frame.attachment.attachmentId } : {}) })
      },
    })

    // 1. Frame capture completes while u-noise is open -> held until flushDeferredAgentDispatch.
    router.dispatchVerifiedUtterance('u-cmd', '点击设置', makeUtterance('点击设置'), undefined)
    gate.resolve(undefined)
    await vi.waitFor(() => { expect(captureSkydiveInitialFrame).toHaveBeenCalledTimes(1) })
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    expect(dispatched).toEqual([])

    openSpeechItem = undefined
    router.flushDeferredAgentDispatch()
    expect(dispatched).toEqual([{ id: 'u-cmd', text: '点击设置', attachmentId: 'deferred-att-1' }])

    // 2. Interruption cancels a deferred agent dispatch so flush becomes a no-op.
    gate = Promise.withResolvers<undefined>()
    openSpeechItem = 'u-noise-2'
    router.dispatchVerifiedUtterance('u-cmd-2', '打开面板', makeUtterance('打开面板'), undefined)
    gate.resolve(undefined)
    await vi.waitFor(() => { expect(captureSkydiveInitialFrame).toHaveBeenCalledTimes(2) })
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    expect(dispatched).toHaveLength(1)

    router.resetForInterruption('u-real')
    openSpeechItem = undefined
    router.flushDeferredAgentDispatch()
    expect(dispatched).toHaveLength(1)

    // 3. Stale prefetched frame (> 1,500ms old) must be discarded and re-captured fresh instead of reusing old screen.
    vi.useFakeTimers()
    try {
      const staleCapture = vi.fn(async () => ({
        attachment: {
          attachmentId: `att-${String(staleCapture.mock.calls.length)}`,
          mediaType: 'image/jpeg' as const,
          bytes: 64,
          width: 1280,
          height: 720,
          name: 'f.jpg',
        },
        target: 'screen' as const,
        width: 1280,
        height: 720,
      }))
      const staleCtx = new Context()
      staleCtx.provide('avenloDesktopPulse', { captureSkydiveInitialFrame: staleCapture } as never)
      const staleDispatched: Array<{ id: string; attachmentId?: string }> = []
      const staleRouter = new SkydiveRouter({
        skydive: true,
        sessionId: 'sess-stale',
        hostCtx: staleCtx,
        sessionSignal: new AbortController().signal,
        lifecycle: new UtteranceLifecycleMachine(),
        isTerminated: () => false,
        isInputInactive: () => false,
        isAgentRunning: () => false,
        emitRoute: () => {},
        recordReflexRequest: () => {},
        recordReflexAck: () => {},
        speakAck: () => {},
        dispatchDelegation: (id, _text, _utterance, frame) => {
          staleDispatched.push({ id, ...(frame ? { attachmentId: frame.attachment.attachmentId } : {}) })
        },
      })
      staleRouter.prefetchFrame('u-fresh')
      expect(staleCapture).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(2_000)
      void staleRouter.dispatchOmniTask('u-fresh', '点击设置', makeUtterance('点击设置'), 'omni_delegated')
      await Promise.resolve()
      await Promise.resolve()
      expect(staleCapture).toHaveBeenCalledTimes(2)
      expect(staleDispatched).toEqual([{ id: 'u-fresh', attachmentId: 'att-2' }])

      // 4. Deferred agent dispatch whose frame aged past 1,500ms while waiting re-captures fresh on flush.
      let openDeferredSpeech: string | undefined = 'u-hold'
      const deferredRouter = new SkydiveRouter({
        skydive: true,
        sessionId: 'sess-stale-deferred',
        hostCtx: staleCtx,
        sessionSignal: new AbortController().signal,
        lifecycle: new UtteranceLifecycleMachine(),
        isTerminated: () => false,
        isInputInactive: () => false,
        isAgentRunning: () => false,
        hasOpenSpeechOtherThan: id => openDeferredSpeech !== undefined && openDeferredSpeech !== id,
        emitRoute: () => {},
        recordReflexRequest: () => {},
        recordReflexAck: () => {},
        speakAck: () => {},
        dispatchDelegation: (id, _text, _utterance, frame) => {
          staleDispatched.push({ id, ...(frame ? { attachmentId: frame.attachment.attachmentId } : {}) })
        },
      })
      void deferredRouter.dispatchOmniTask('u-def-stale', '点击设置', makeUtterance('点击设置'), 'omni_delegated')
      await Promise.resolve()
      await Promise.resolve()
      expect(staleCapture).toHaveBeenCalledTimes(3)
      await vi.advanceTimersByTimeAsync(2_000)
      openDeferredSpeech = undefined
      deferredRouter.flushDeferredAgentDispatch()
      await Promise.resolve()
      await Promise.resolve()
      expect(staleCapture).toHaveBeenCalledTimes(4)
      expect(staleDispatched.at(-1)).toEqual({ id: 'u-def-stale', attachmentId: 'att-4' })

      // 5. If new speech opens DURING async stale re-capture in flushDeferredAgentDispatch, re-defer instead of dispatching mid-speech.
      const slowGate = Promise.withResolvers<{
        attachment: { attachmentId: string; mediaType: 'image/jpeg'; bytes: number; width: number; height: number; name: string }
        target: 'screen'
        width: number
        height: number
        capturedAtMs: number
      }>()
      staleCapture.mockImplementationOnce(async () => ({
        attachment: { attachmentId: 'att-warm-old', mediaType: 'image/jpeg' as const, bytes: 64, width: 1280, height: 720, name: 'f.jpg' },
        target: 'screen' as const,
        width: 1280,
        height: 720,
        capturedAtMs: Date.now() - 1_200,
      }))
      staleCapture.mockImplementationOnce(() => slowGate.promise)
      openDeferredSpeech = 'u-hold-2'
      void deferredRouter.dispatchOmniTask('u-redefer', '打开设置', makeUtterance('打开设置'), 'omni_delegated')
      await Promise.resolve()
      await Promise.resolve()
      // Only 500ms passes, yet true capturedAtMs age is 1,200 + 500 = 1,700ms > 1,500ms -> stale!
      await vi.advanceTimersByTimeAsync(500)
      openDeferredSpeech = undefined
      const countBeforeFlush = staleDispatched.length
      deferredRouter.flushDeferredAgentDispatch()
      // New speech opens BEFORE async re-capture resolves.
      openDeferredSpeech = 'u-new-speech'
      slowGate.resolve({
        attachment: { attachmentId: 'att-fresh-redefer', mediaType: 'image/jpeg', bytes: 64, width: 1280, height: 720, name: 'f.jpg' },
        target: 'screen',
        width: 1280,
        height: 720,
        capturedAtMs: Date.now(),
      })
      await Promise.resolve()
      await Promise.resolve()
      expect(staleDispatched).toHaveLength(countBeforeFlush)
      // Once the overlapping speech ends as noise, the next flush dispatches the re-deferred fresh frame.
      openDeferredSpeech = undefined
      deferredRouter.flushDeferredAgentDispatch()
      expect(staleDispatched).toHaveLength(countBeforeFlush + 1)
      expect(staleDispatched.at(-1)).toEqual({ id: 'u-redefer', attachmentId: 'att-fresh-redefer' })
      await staleCtx.fiber.dispose()
    } finally {
      vi.useRealTimers()
    }

    await hostCtx.fiber.dispose()
  })

  it('keeps utterance-owned reflex settlement and fallback isolated from concurrent session-owned play_control', async () => {
    const hostCtx = new Context()
    const keyDeferred = Promise.withResolvers<{ handled: boolean; reason?: string }>()
    const dispatchSkydiveReflexKey = vi.fn(() => keyDeferred.promise)
    const handleSkydivePlayControl = vi.fn(() => ({ handled: true, spokenAck: '已暂停。' }))
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey, handleSkydivePlayControl } as never)

    const delegations: string[] = []
    const sessionAcks: string[] = []
    const router = new SkydiveRouter({
      skydive: true,
      sessionId: 'sess-lanes',
      hostCtx,
      sessionSignal: new AbortController().signal,
      lifecycle: new UtteranceLifecycleMachine(),
      isTerminated: () => false,
      isInputInactive: () => false,
      isAgentRunning: () => false,
      emitRoute: () => {},
      recordReflexRequest: () => {},
      recordReflexAck: () => {},
      speakAck: () => {},
      dispatchDelegation: (_id, text) => { delegations.push(text) },
    })

    // Utterance-owned reflex is in flight when a concurrent session-owned play_control arrives.
    router.dispatchVerifiedUtterance('u-open', '打开设置', makeUtterance('打开设置'), classifySkydiveVoiceReflex('打开设置'))
    router.dispatchSessionOwnedReflex(
      { kind: 'play_control', action: 'pause' },
      () => {},
      (ack) => { sessionAcks.push(ack) },
    )
    await vi.waitFor(() => { expect(sessionAcks).toEqual(['已暂停。']) })

    keyDeferred.resolve({ handled: false, reason: 'target_not_found' })
    await vi.waitFor(() => { expect(delegations).toEqual(['打开设置']) })

    // Two concurrent non-stop utterance reflexes must not drop the earlier utterance's fallback delegation.
    const openDeferred = Promise.withResolvers<{ handled: boolean; reason?: string }>()
    dispatchSkydiveReflexKey.mockImplementationOnce(() => openDeferred.promise)
    dispatchSkydiveReflexKey.mockResolvedValueOnce({ handled: true })
    router.dispatchVerifiedUtterance('u-open-2', '打开画图', makeUtterance('打开画图'), classifySkydiveVoiceReflex('打开画图'))
    router.dispatchVerifiedUtterance('u-key-2', '左', makeUtterance('左'), classifySkydiveVoiceReflex('左'))
    openDeferred.resolve({ handled: false, reason: 'target_not_found' })
    await vi.waitFor(() => { expect(delegations).toEqual(['打开设置', '打开画图']) })
    await hostCtx.fiber.dispose()
  })

  it('attaches the Turn-1 frame regardless of transport and reuses an in-flight prefetch', async () => {
    const frame = {
      target: 'screen',
      attachment: { attachmentId: 'a1', mediaType: 'image/jpeg', size: 1, name: 'f.jpg' },
      captureMs: 1,
    }
    const hostCtx = new Context()
    const captureSkydiveInitialFrame = vi.fn(async () => frame)
    hostCtx.provide('avenloDesktopPulse', { captureSkydiveInitialFrame } as never)

    const calls: Array<{ text: string; frame: unknown }> = []
    const router = new SkydiveRouter({
      skydive: true,
      sessionId: 'sess-webrtc-frame',
      hostCtx,
      sessionSignal: new AbortController().signal,
      lifecycle: new UtteranceLifecycleMachine(),
      isTerminated: () => false,
      isInputInactive: () => false,
      isAgentRunning: () => false,
      emitRoute: () => {},
      recordReflexRequest: () => {},
      recordReflexAck: () => {},
      speakAck: () => {},
      dispatchDelegation: (_id, text, _u, f) => { calls.push({ text, frame: f }) },
    })

    router.dispatchVerifiedUtterance('u1', '帮我打开设置', makeUtterance('帮我打开设置'), undefined)
    await vi.waitFor(() => { expect(calls).toHaveLength(1) })
    expect(calls[0]).toEqual({ text: '帮我打开设置', frame })
    expect(captureSkydiveInitialFrame).toHaveBeenCalledTimes(1)

    router.prefetchFrame('u2')
    router.dispatchVerifiedUtterance('u2', '点击保存', makeUtterance('点击保存'), undefined)
    await vi.waitFor(() => { expect(calls).toHaveLength(2) })
    expect(calls[1]).toEqual({ text: '点击保存', frame })
    expect(captureSkydiveInitialFrame).toHaveBeenCalledTimes(2)

    await hostCtx.fiber.dispose()
  })

  it('cancels in-flight initial-frame wait and deferred agent dispatch when callSignal aborts', async () => {
    const hostCtx = new Context()
    const frameGate = Promise.withResolvers<undefined>()
    let seenCaptureSignal: AbortSignal | undefined
    const captureSkydiveInitialFrame = vi.fn((_sid: string, sig?: AbortSignal) => {
      seenCaptureSignal = sig
      return frameGate.promise
    })
    hostCtx.provide('avenloDesktopPulse', { captureSkydiveInitialFrame } as never)

    const dispatched: string[] = []
    let openSpeech: string | undefined
    const router = new SkydiveRouter({
      skydive: true,
      sessionId: 'sess-call-abort',
      hostCtx,
      sessionSignal: new AbortController().signal,
      lifecycle: new UtteranceLifecycleMachine(),
      isTerminated: () => false,
      isInputInactive: () => false,
      isAgentRunning: () => false,
      hasOpenSpeechOtherThan: id => openSpeech !== undefined && openSpeech !== id,
      emitRoute: () => {},
      recordReflexRequest: () => {},
      recordReflexAck: () => {},
      speakAck: () => {},
      dispatchDelegation: (id) => { dispatched.push(id) },
    })

    // 1. Aborting callSignal while waiting on initial frame aborts captureSignal and suppresses dispatch.
    const ctrl1 = new AbortController()
    void router.dispatchOmniTask('u-ab-1', '打开微信发消息', makeUtterance('打开微信发消息'), 'omni_delegated', undefined, ctrl1.signal)
    expect(seenCaptureSignal?.aborted).toBe(false)
    ctrl1.abort()
    expect(seenCaptureSignal?.aborted).toBe(true)
    frameGate.resolve(undefined)
    await Promise.resolve()
    await Promise.resolve()
    expect(dispatched).toEqual([])

    // 2. Aborting callSignal while deferred immediately settles and drops the deferred dispatch without waiting for flush.
    captureSkydiveInitialFrame.mockResolvedValueOnce(undefined)
    openSpeech = 'u-other'
    const ctrl2 = new AbortController()
    let settledWhileParked = false
    const parkedDone = router.dispatchOmniTask('u-ab-2', '查天气', makeUtterance('查天气'), 'omni_delegated', undefined, ctrl2.signal)
      .then(() => { settledWhileParked = true })
    await Promise.resolve()
    await Promise.resolve()
    expect(settledWhileParked).toBe(false)
    ctrl2.abort()
    await parkedDone
    expect(settledWhileParked).toBe(true)
    openSpeech = undefined
    router.flushDeferredAgentDispatch()
    await Promise.resolve()
    expect(dispatched).toEqual([])
    await hostCtx.fiber.dispose()
  })
})
