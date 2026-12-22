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
      getActiveUtterance: () => undefined,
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
      getActiveUtterance: () => uSemantic,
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
      getActiveUtterance: () => undefined,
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
      getActiveUtterance: () => undefined,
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
      getActiveUtterance: () => undefined,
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
      getActiveUtterance: () => undefined,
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
})
