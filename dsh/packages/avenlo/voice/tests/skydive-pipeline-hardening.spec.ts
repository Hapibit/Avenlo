import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import { parseSkydiveFastActionArgs, summarizeSessionUpdatedConfig } from '../src/aliyun/client-wire-helpers.ts'
import { AliyunWebRtcSession } from '../src/aliyun/webrtc.ts'
import { LiveCallRegistry } from '../src/controller.ts'
import type { ActiveUtterance } from '../src/controller-helpers.js'
import { renderLiveInstructions } from '../src/prompts.ts'
import {
  OMNI_CHATTER_NO_TOOL_GRACE_MS,
  OMNI_FALLBACK_PREFETCH_DELAY_MS,
  SkydiveFastPathCoordinator,
} from '../src/skydive-fast-path.ts'
import {
  classifySkydiveVoiceReflex,
  extractSpeculativeClickTarget,
  isAnnotateOnlySkydiveQuestion,
  isDirectStreamDesktopCommand,
  isNegatedSkydiveUtterance,
  isOmniContinuationEligibleCommand,
  isSingleStepOmniFastActionCandidate,
} from '../src/skydive-reflex.ts'
import { SkydiveTaskScheduler } from '../src/skydive-task-scheduler.ts'
import type { VoiceProvider, VoiceProviderEvents, VoiceProviderSession } from '../src/provider/types.ts'

const flush = async (): Promise<void> => {
  await Promise.resolve()
  await new Promise<void>(resolve => setImmediate(resolve))
}

function makeActiveUtterance(text: string): ActiveUtterance {
  const now = Date.now()
  return {
    id: 1,
    startedAt: now,
    text,
    dispatched: true,
    hasAsrFinal: true,
    hasToolDelegation: false,
    trace: { turn: 1, createdAt: now, startedAt: now },
  }
}

function makeFakeAgent(
  id: string,
  ctx: Context | { get: () => unknown; on: () => () => void } = { get: () => undefined, on: () => () => {} },
) {
  const followup = vi.fn()
  const steer = vi.fn()
  const remove = vi.fn()
  const agent: Agent = {
    id,
    status: 'idle',
    ctx,
    session: { id, events: [], append: vi.fn() },
    inbox: { nextTurn: [], nextStep: [], remove },
    followup,
    steer,
  } as never
  return { agent, followup, steer, remove }
}

describe('Skydive voice pipeline hardening (P0/P1/P2)', () => {
  it('A6a: rejects late ASR #1 when newer #2 is still unresolved, but still accepts #1 if #2 resolves to empty noise', async () => {
    const built = makeFakeAgent('skydive-a6a-session')
    let events!: VoiceProviderEvents
    const provider: VoiceProvider = {
      kind: 'aliyun',
      sessionOwned: false,
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, nextEvents) => {
        events = nextEvents
        return {
          kind: 'aliyun',
          callId: 'call-a6a',
          transport: 'aliyun-websocket',
          sessionOwned: false,
          connect: async () => { events.onEvent({ type: 'session.started', session: { id: 'call-a6a' } }) },
          send: async () => {},
          sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, turnSettleMs: 0 })
    const call = await registry.start({ sessionId: 'skydive-a6a-session', skydive: true })
    try {
      // Case 1: #2 is still unresolved -> late #1 MUST be rejected.
      events.onEvent({ type: 'user.speech.started', itemId: 'utt-1' })
      events.onEvent({ type: 'user.speech.started', itemId: 'utt-2' })
      events.onFinalTranscript?.('utt-1', '打开浏览器')
      await flush()
      expect(built.followup).not.toHaveBeenCalled()

      // #2 completes -> accepted.
      events.onFinalTranscript?.('utt-2', '打开记事本')
      await flush()
      expect(built.followup).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(built.followup.mock.calls[0])).toContain('打开记事本')

      // Case 2: #4 resolves to empty noise before #3 arrives -> #3 MUST still be accepted.
      events.onEvent({ type: 'user.speech.started', itemId: 'utt-3' })
      events.onEvent({ type: 'user.speech.started', itemId: 'noise-4' })
      events.onFinalTranscript?.('noise-4', '')
      events.onFinalTranscript?.('utt-3', '打开计算器')
      await flush()
      expect(built.followup).toHaveBeenCalledTimes(2)
      expect(JSON.stringify(built.followup.mock.calls[1])).toContain('打开计算器')
    } finally {
      await call.close()
    }
  })

  it('sends response.cancel immediately on WebRTC speech_started when an active response exists', async () => {
    const sent: Record<string, unknown>[] = []
    const onSkydiveFastAction = vi.fn()
    const abort = new AbortController()
    const session = new AliyunWebRtcSession(
      { apiKey: 'test-key', baseUrl: 'https://dashscope.aliyuncs.com', model: 'qwen3.8-omni-flash-realtime' },
      'https://dashscope.aliyuncs.com/api/v1/webrtc/realtime',
      'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\n',
      {
        sessionId: 's1',
        realtimeSessionId: 'rt-cancel',
        voice: 'Cherry',
        instructions: 'test',
        skydive: true,
        signal: abort.signal,
      },
      { onEvent: vi.fn(), onClose: vi.fn(), onSkydiveFastAction },
    )
    session.attachWebRtcSender((payload) => { sent.push(payload) })
    session.handleWebRtcOpen()
    session.handleWebRtcEvent({ type: 'session.updated', session: { id: 'rt-cancel' } })
    session.handleWebRtcEvent({ type: 'response.created', response: { id: 'resp-active-1' } })
    sent.length = 0

    session.handleWebRtcEvent({ type: 'input_audio_buffer.speech_started', item_id: 'item-barge' })
    expect(sent.some(frame => frame.type === 'response.cancel' && frame.response_id === 'resp-active-1')).toBe(true)
    await session.close()
  })

  it('A3: allows attributed requestToolContinuation (after and before response.done) while rejecting ordinary response.create', async () => {
    const sent: Record<string, unknown>[] = []
    const onSkydiveFastAction = vi.fn()
    const abort = new AbortController()
    const session = new AliyunWebRtcSession(
      { apiKey: 'test-key', baseUrl: 'https://dashscope.aliyuncs.com', model: 'qwen3.8-omni-flash-realtime' },
      'https://dashscope.aliyuncs.com/api/v1/webrtc/realtime',
      'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\n',
      {
        sessionId: 's-a3',
        realtimeSessionId: 'rt-a3',
        voice: 'Cherry',
        instructions: 'test',
        skydive: true,
        signal: abort.signal,
      },
      { onEvent: vi.fn(), onClose: vi.fn(), onSkydiveFastAction },
    )
    session.attachWebRtcSender((payload) => { sent.push(payload) })
    session.handleWebRtcOpen()
    session.handleWebRtcEvent({ type: 'session.updated', session: { id: 'rt-a3' } })

    // Timing 1: requestToolContinuation AFTER resp-1 response.done.
    session.handleWebRtcEvent({ type: 'input_audio_buffer.speech_started', item_id: 'utt-open' })
    session.handleWebRtcEvent({ type: 'input_audio_buffer.speech_stopped', item_id: 'utt-open' })
    session.handleWebRtcEvent({ type: 'response.created', response: { id: 'resp-1' } })
    session.handleWebRtcEvent({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-1',
      call_id: 'call-1',
      name: 'skydive_fast_action',
      arguments: JSON.stringify({ action: 'click', x: 100, y: 980 }),
    })
    expect(onSkydiveFastAction).toHaveBeenCalledTimes(1)
    session.handleWebRtcEvent({ type: 'response.done', response: { id: 'resp-1', status: 'completed' } })

    sent.length = 0
    expect(session.requestToolContinuation(
      'call-1',
      JSON.stringify({ status: 'executed', step: 1 }),
      { itemId: 'utt-open', taskId: 'task-1' },
    )).toBe(true)
    expect(sent.map(f => f.type)).toEqual(['conversation.item.create', 'response.create'])

    // Server creates resp-2 claiming the continuation slot -> inherits 'utt-open'.
    session.handleWebRtcEvent({ type: 'response.created', response: { id: 'resp-2' } })
    session.handleWebRtcEvent({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-2',
      call_id: 'call-2',
      name: 'skydive_fast_action',
      arguments: JSON.stringify({ action: 'click', x: 250, y: 300 }),
    })
    expect(onSkydiveFastAction).toHaveBeenCalledTimes(2)
    expect(onSkydiveFastAction.mock.calls[1]?.[0]).toBe('utt-open')

    // Timing 2: requestToolContinuation BEFORE resp-2 response.done (server still busy) -> queues response.create until response.done.
    sent.length = 0
    expect(session.requestToolContinuation(
      'call-2',
      JSON.stringify({ status: 'executed', step: 2 }),
      { itemId: 'utt-open', taskId: 'task-1' },
    )).toBe(true)
    expect(sent.map(f => f.type)).toEqual(['conversation.item.create'])

    session.handleWebRtcEvent({ type: 'response.done', response: { id: 'resp-2', status: 'completed' } })
    expect(sent.map(f => f.type)).toEqual(['conversation.item.create', 'response.create'])

    session.handleWebRtcEvent({ type: 'response.created', response: { id: 'resp-3' } })
    session.handleWebRtcEvent({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-3',
      call_id: 'call-3',
      name: 'skydive_fast_action',
      arguments: JSON.stringify({ action: 'click', x: 300, y: 400 }),
    })
    expect(onSkydiveFastAction).toHaveBeenCalledTimes(3)
    expect(onSkydiveFastAction.mock.calls[2]?.[0]).toBe('utt-open')
    session.handleWebRtcEvent({ type: 'response.done', response: { id: 'resp-3', status: 'completed' } })

    // Ordinary client-initiated speakable response MUST still be rejected with unattributed_utterance.
    sent.length = 0
    await session.send({ type: 'session.context.append', channel: 'speakable', content: [{ type: 'input_text', text: 'hi' }] })
    session.handleWebRtcEvent({ type: 'response.created', response: { id: 'resp-ordinary' } })
    session.handleWebRtcEvent({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-ordinary',
      call_id: 'call-ordinary',
      name: 'skydive_fast_action',
      arguments: JSON.stringify({ action: 'click', x: 500, y: 500 }),
    })
    expect(onSkydiveFastAction).toHaveBeenCalledTimes(3)
    expect(sent.some(f => f.type === 'conversation.item.create'
      && JSON.stringify(f).includes('unattributed_utterance'))).toBe(true)
    await session.close()
  })

  it('enforces annotate-only guard for locate/how questions and skips recordFastActionAck on unverified direct_stream', async () => {
    expect(isAnnotateOnlySkydiveQuestion('设置按钮在哪')).toBe(true)
    expect(isAnnotateOnlySkydiveQuestion('这个怎么点')).toBe(true)
    expect(isAnnotateOnlySkydiveQuestion('帮我点一下设置按钮')).toBe(false)
    expect(isOmniContinuationEligibleCommand('打开浏览器')).toBe(true)
    expect(isOmniContinuationEligibleCommand('设置按钮在哪')).toBe(false)

    const ctx = new Context()
    const dispatchOmni = vi.fn(async () => ({ handled: true, performed: 'annotate' }))
    const dispatchDirect = vi.fn(async () => ({ handled: true, spokenAck: '操作已送达，但画面暂未变化。', verifiedChange: false }))
    const pulseKey: string = 'avenloDesktopPulse'
    ctx.provide(pulseKey, {
      dispatchSkydiveOmniAction: dispatchOmni,
      dispatchSkydiveDirectStream: dispatchDirect,
    })

    const respondToFunctionCall = vi.fn()
    const requestToolContinuation = vi.fn(() => true)
    const recordFastActionRequest = vi.fn()
    const recordFastActionAck = vi.fn()
    const speakOmniAck = vi.fn()
    let activeCommandId: MessageId | undefined
    const controller = new AbortController()
    const provider: VoiceProviderSession = {
      kind: 'aliyun',
      callId: 'c1',
      transport: 'aliyun-webrtc',
      connect: async () => {},
      send: async () => {},
      sendAudio: async () => {},
      cancelSpeech: async () => {},
      close: async () => {},
      respondToFunctionCall,
      requestToolContinuation,
    }
    const fastPath = new SkydiveFastPathCoordinator({
      skydive: true,
      transport: 'aliyun-webrtc',
      sessionId: 'sess-guard',
      hostCtx: ctx,
      provider,
      sessionSignal: controller.signal,
      isTerminated: () => false,
      isInputInactive: () => false,
      getActiveUtterance: () => undefined,
      getActiveCommandId: () => activeCommandId,
      retireSkydiveCommand: () => { activeCommandId = undefined },
      bindDirectCommand: (id) => { activeCommandId = id },
      clearDirectCommand: () => { activeCommandId = undefined },
      discardDirectCommand: () => { activeCommandId = undefined },
      recordSpokenUser: () => {},
      emitWorking: () => {},
      settleListening: () => {},
      speakOmniAck,
      recordFastActionRequest,
      recordFastActionAck,
      dispatchDelegation: () => {},
    })

    try {
      // 1. Ask-only utterance rejects click.
      const askUtt = makeActiveUtterance('设置按钮在哪')
      fastPath.dispatchVerifiedOmniUtterance('utt-ask', '设置按钮在哪', askUtt, undefined)
      fastPath.handleSkydiveFastAction('utt-ask', 'call-click', { action: 'click', x: 100, y: 100 })
      expect(dispatchOmni).not.toHaveBeenCalled()
      expect(respondToFunctionCall).toHaveBeenCalledWith(
        'call-click',
        expect.stringContaining('annotate_only_question'),
      )

      // 2. Unverified direct_stream (no_change) must NOT record firstInputAck.
      const navUtt = makeActiveUtterance('打开浏览器')
      fastPath.dispatchVerifiedOmniUtterance('utt-nav', '打开浏览器', navUtt, undefined)
      fastPath.handleProviderResponseEnded(false, 'utt-nav')
      await vi.waitFor(() => { expect(dispatchDirect).toHaveBeenCalledTimes(1) })
      await flush()
      expect(recordFastActionRequest).toHaveBeenCalledTimes(1)
      expect(recordFastActionAck).not.toHaveBeenCalled()
    } finally {
      fastPath.resetForInterruption('cancelled', true)
      await ctx.fiber.dispose()
    }
  })

  it('SkydiveTaskScheduler enforces step/no-progress budgets, 4-claim output, and no escalation after delivered input', () => {
    const scheduler = new SkydiveTaskScheduler()
    const task = scheduler.beginTask({
      sessionId: 's-arch',
      callGeneration: 1,
      utteranceId: 'u-arch',
      utteranceText: '打开浏览器，打开收藏夹',
      sourceId: 'webrtc_video',
      allowContinuation: true,
      startedAt: 1_000,
    })
    expect(task.state).toBe('awaiting_proposal')
    expect(scheduler.canEscalateToPlanner()).toBe(true)

    // Step 1 delivered & UI changed -> continue.
    scheduler.markExecuting('c1', 'click', 'r1', 1_050)
    const d1 = scheduler.recordStepOutcome({
      inputDelivered: true,
      performed: 'click',
      observedCursor: { x: 120, y: 1050 },
      uiChanged: true,
      verificationSource: 'mad',
      activeWindow: '[chrome.exe] New Tab',
      focusChanged: true,
    }, 1_120)
    expect(d1).toBe('continue')
    expect(scheduler.canEscalateToPlanner()).toBe(false)
    const out1 = JSON.parse(scheduler.buildToolObservationOutput({
      inputDelivered: true,
      performed: 'click',
      observedCursor: { x: 120, y: 1050 },
      uiChanged: true,
      verificationSource: 'mad',
      activeWindow: '[chrome.exe] New Tab',
      focusChanged: true,
    }, d1)) as Record<string, unknown>
    expect(out1).toMatchObject({
      status: 'executed',
      decision: 'continue',
      input_delivered: true,
      cursor_confirmed: true,
      ui_changed: true,
      verification_source: 'mad',
      focus_changed: true,
    })

    // Post-input failure MUST return 'stop_uncertain', NEVER 'escalate'.
    scheduler.markExecuting('c2', 'click', 'r2', 1_200)
    expect(scheduler.recordStepOutcome({ inputDelivered: false, reason: 'driver_timeout' }, 1_250)).toBe('stop_uncertain')

    // Two consecutive unchanged delivered steps trigger 'stop_no_progress'.
    scheduler.beginTask({
      sessionId: 's-arch',
      callGeneration: 2,
      utteranceId: 'u-np',
      utteranceText: '点开图标',
      sourceId: 'webrtc_video',
      allowContinuation: true,
      startedAt: 2_000,
    })
    scheduler.markExecuting('c3', 'click', 'r3', 2_020)
    expect(scheduler.recordStepOutcome({ inputDelivered: true, uiChanged: false }, 2_060)).toBe('continue')
    scheduler.markExecuting('c4', 'click', 'r4', 2_100)
    expect(scheduler.recordStepOutcome({ inputDelivered: true, uiChanged: false }, 2_150)).toBe('stop_no_progress')
    const telemetry = scheduler.complete('no_progress_limit')
    expect(telemetry).toMatchObject({ state: 'completed', stepCount: 2, deliveredInputs: 2, noProgressCount: 2 })
    expect(scheduler.current).toBeUndefined()
  })

  it('summarizeSessionUpdatedConfig reports accepted semantic_vad_ec vs server downgrade', () => {
    expect(summarizeSessionUpdatedConfig({
      session: { turn_detection: { type: 'semantic_vad_ec', silence_duration_ms: 500, threshold: 0.45 } },
    })).toEqual({
      vadType: 'semantic_vad_ec',
      silenceDurationMs: 500,
      threshold: 0.45,
      downgradedFromEc: false,
    })
    expect(summarizeSessionUpdatedConfig({
      session: { turn_detection: { type: 'server_vad', silence_duration_ms: 800 } },
    })).toEqual({
      vadType: 'server_vad',
      silenceDurationMs: 800,
      downgradedFromEc: true,
    })
  })

  it('single-brain WebRTC Omni runs multi-step GUI tasks (click -> wait -> click -> done) past 900ms, handles explicit escalation, and leaves visual Q&A alone', async () => {
    vi.useFakeTimers()
    try {
      const sharedPrompt = renderLiveInstructions('', { skydive: true, shareScreen: true })
      expect(sharedPrompt).toContain('primary desktop controller')
      expect(sharedPrompt).toContain('drag')
      expect(sharedPrompt).toContain('wait')

      expect(parseSkydiveFastActionArgs({ action: 'drag', x: 100, y: 200, to_x: 600, to_y: 250 })).toEqual({
        action: 'drag', x: 100, y: 200, toX: 600, toY: 250,
      })
      expect(parseSkydiveFastActionArgs({ action: 'wait', wait_ms: 700 })).toEqual({ action: 'wait', waitMs: 700 })

      const ctx = new Context()
      const dispatchOmni = vi.fn(async (_sid: string, req: { action: string }) => {
        if (req.action === 'wait') {
          return { handled: true, observeOnly: true, inputDelivered: false, performed: 'wait', activeWindow: '[chrome.exe] Browser' }
        }
        return {
          handled: true,
          inputDelivered: true,
          performed: 'click',
          observedCursor: { x: 200, y: 200 },
          uiChanged: true,
          verificationSource: 'roi',
          activeWindow: '[chrome.exe] Bookmarks',
          focusChanged: true,
        }
      })
      const pulseKey: string = 'avenloDesktopPulse'
      ctx.provide(pulseKey, { dispatchSkydiveOmniAction: dispatchOmni })

      const respondToFunctionCall = vi.fn()
      const requestToolContinuation = vi.fn(
        (_callId: string, _output: string, _attribution: { readonly itemId: string; readonly taskId: string }) => true,
      )
      const dispatchDelegation = vi.fn()
      const controller = new AbortController()
      const provider: VoiceProviderSession = {
        kind: 'aliyun',
        callId: 'c-single-brain',
        transport: 'aliyun-webrtc',
        connect: async () => {},
        send: async () => {},
        sendAudio: async () => {},
        cancelSpeech: async () => {},
        close: async () => {},
        respondToFunctionCall,
        requestToolContinuation,
      }
      const fastPath = new SkydiveFastPathCoordinator({
        skydive: true,
        transport: 'aliyun-webrtc',
        sessionId: 'sess-single-brain',
        hostCtx: ctx,
        provider,
        sessionSignal: controller.signal,
        isTerminated: () => false,
        isInputInactive: () => false,
        getActiveUtterance: () => undefined,
        getActiveCommandId: () => undefined,
        retireSkydiveCommand: () => {},
        bindDirectCommand: () => {},
        clearDirectCommand: () => {},
        discardDirectCommand: () => {},
        recordSpokenUser: () => {},
        emitWorking: () => {},
        settleListening: () => {},
        speakOmniAck: () => {},
        dispatchDelegation,
      })

      try {
        // 1. Multi-step visible task ("打开浏览器，打开收藏夹，找到我刚才指的那个文件夹") starts at 900ms (past old 260/650ms cliff).
        const goal = '打开浏览器，打开收藏夹，找到我刚才指的那个文件夹'
        fastPath.dispatchVerifiedOmniUtterance('utt-ms', goal, makeActiveUtterance(goal), undefined)
        await vi.advanceTimersByTimeAsync(900)
        expect(dispatchDelegation).not.toHaveBeenCalled()

        fastPath.handleSkydiveFastAction('utt-ms', 'call-s1', { action: 'click', x: 100, y: 980 })
        await vi.waitFor(() => { expect(requestToolContinuation).toHaveBeenCalledTimes(1) })
        // Observe-only wait step does NOT increment deliveredInputs or escalate.
        fastPath.handleSkydiveFastAction('utt-ms', 'call-s2', { action: 'wait', waitMs: 500 })
        await vi.waitFor(() => { expect(requestToolContinuation).toHaveBeenCalledTimes(2) })
        const waitOutput = JSON.parse(String(requestToolContinuation.mock.calls[1]?.[1])) as Record<string, unknown>
        expect(waitOutput).toMatchObject({ status: 'observed', input_delivered: false, decision: 'continue' })

        // Post-input voice_delegate_task escalation MUST be rejected to prevent dual-model race clicking.
        fastPath.handleSkydiveEscalationRequested('utt-ms', 'call-esc-late', goal)
        expect(dispatchDelegation).not.toHaveBeenCalled()
        expect(respondToFunctionCall).toHaveBeenCalledWith(
          'call-esc-late',
          expect.stringContaining('post_input_escalation_blocked'),
        )

        // Step 3 click + Omni verbal completion ends task cleanly with ZERO outer delegation.
        fastPath.handleSkydiveFastAction('utt-ms', 'call-s3', { action: 'click', x: 400, y: 300 })
        await vi.waitFor(() => { expect(requestToolContinuation).toHaveBeenCalledTimes(3) })
        fastPath.handleProviderResponseEnded(false, 'utt-ms')
        expect(dispatchDelegation).not.toHaveBeenCalled()

        // 2. Explicit escalation BEFORE any input wakes immediately at 0ms.
        const escUtt = '帮我读一下这个仓库的测试报告'
        fastPath.dispatchVerifiedOmniUtterance('utt-esc', escUtt, makeActiveUtterance(escUtt), undefined)
        fastPath.handleSkydiveEscalationRequested('utt-esc', 'call-esc-0', escUtt)
        await vi.waitFor(() => { expect(dispatchDelegation).toHaveBeenCalledTimes(1) })
        expect(respondToFunctionCall).toHaveBeenCalledWith('call-esc-0', expect.stringContaining('escalated'))

        // 3. Visual Q&A answered verbally by Omni completes cleanly with ZERO unwanted delegation fallback.
        const qaUtt = '我屏幕上现在开着什么'
        fastPath.dispatchVerifiedOmniUtterance('utt-qa', qaUtt, makeActiveUtterance(qaUtt), undefined)
        fastPath.handleProviderResponseEnded(false, 'utt-qa')
        await vi.advanceTimersByTimeAsync(100)
        expect(dispatchDelegation).toHaveBeenCalledTimes(1)
      } finally {
        fastPath.resetForInterruption('cancelled', true)
        await ctx.fiber.dispose()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores cancelled provider responses without marking no-action, falling back, or completing continuation', async () => {
    const ctx = new Context()
    const respondToFunctionCall = vi.fn()
    const requestToolContinuation = vi.fn(() => true)
    const dispatchOmni = vi.fn(async () => ({ handled: true, performed: 'click' }))
    const dispatchDirect = vi.fn(async () => ({ handled: true, spokenAck: 'ok', verifiedChange: true }))
    const dispatchDelegation = vi.fn()
    const pulseKey: string = 'avenloDesktopPulse'
    ctx.provide(pulseKey, {
      dispatchSkydiveOmniAction: dispatchOmni,
      dispatchSkydiveDirectStream: dispatchDirect,
    })
    const provider: VoiceProviderSession = {
      kind: 'aliyun',
      callId: 'call-cancelled-end',
      transport: 'aliyun-webrtc',
      sessionOwned: true,
      connect: async () => {},
      send: async () => {},
      sendAudio: async () => {},
      cancelSpeech: async () => {},
      close: async () => {},
      respondToFunctionCall,
      requestToolContinuation,
    }
    const fastPath = new SkydiveFastPathCoordinator({
      skydive: true,
      transport: 'aliyun-webrtc',
      sessionId: 'sess-cancelled-end',
      hostCtx: ctx,
      provider,
      sessionSignal: new AbortController().signal,
      isTerminated: () => false,
      isInputInactive: () => false,
      getActiveUtterance: () => undefined,
      getActiveCommandId: () => undefined,
      retireSkydiveCommand: () => {},
      bindDirectCommand: () => {},
      clearDirectCommand: () => {},
      discardDirectCommand: () => {},
      recordSpokenUser: () => {},
      emitWorking: () => {},
      settleListening: () => {},
      speakOmniAck: () => {},
      dispatchDelegation,
    })

    try {
      // Cancelled response before dispatch must NOT poison earlyOmniNoActionItemId.
      fastPath.handleProviderResponseEnded(false, 'utt-cancel-early', true)
      const cmd = '打开浏览器'
      fastPath.dispatchVerifiedOmniUtterance('utt-cancel-early', cmd, makeActiveUtterance(cmd), undefined)
      await flush()
      expect(dispatchDirect).not.toHaveBeenCalled()

      // Cancelled response while awaiting Omni (no chatter) must NOT trigger slow fallback.
      fastPath.handleProviderResponseEnded(false, 'utt-cancel-early', true)
      // Unattributed client-initiated response.done (itemId undefined) must NOT abort awaiting Omni.
      fastPath.handleProviderResponseEnded(false, undefined, false)
      // Chatter followed by fast-action tool-start (extended=true) then cancelled must NOT fall back either.
      fastPath.handleProviderChatterStarted('utt-cancel-early')
      fastPath.handleSkydiveFastActionStarted('utt-cancel-early')
      fastPath.handleProviderResponseEnded(false, 'utt-cancel-early', true)
      await flush()
      expect(dispatchDirect).not.toHaveBeenCalled()
      expect(dispatchDelegation).not.toHaveBeenCalled()

      // Non-cancelled end afterwards STILL triggers fallback cleanly.
      fastPath.handleProviderResponseEnded(false, 'utt-cancel-early', false)
      await vi.waitFor(() => { expect(dispatchDirect).toHaveBeenCalledTimes(1) })
    } finally {
      fastPath.resetForInterruption('cancelled', true)
      await ctx.fiber.dispose()
    }
  })

  it('V-1..V-3: counts focusChanged as progress, covers IDE/form spoken verbs symmetrically, and prefetches fallback frame + wakes early on chatter', async () => {
    // V-2: focusChanged === true resets noProgressCount even when uiChanged === false
    const scheduler = new SkydiveTaskScheduler()
    scheduler.beginTask({
      sessionId: 's-focus-prog',
      callGeneration: 1,
      utteranceId: 'u-focus',
      utteranceText: '点击输入框输入内容',
      sourceId: 'webrtc_video',
      allowContinuation: true,
      startedAt: 1_000,
    })
    scheduler.markExecuting('c-miss', 'click', 'r-1', 1_010)
    expect(scheduler.recordStepOutcome({ inputDelivered: true, uiChanged: false }, 1_040)).toBe('continue')
    const guidanceNoChange = JSON.parse(scheduler.buildToolObservationOutput({ inputDelivered: true, uiChanged: false }, 'continue')) as Record<string, unknown>
    expect(String(guidanceNoChange.next_guidance)).toContain('double_click')

    scheduler.markExecuting('c-focus', 'click', 'r-2', 1_080)
    expect(scheduler.recordStepOutcome({ inputDelivered: true, uiChanged: false, focusChanged: true }, 1_120)).toBe('continue')
    expect(scheduler.current?.noProgressCount).toBe(0)
    const guidanceFocused = JSON.parse(scheduler.buildToolObservationOutput({ inputDelivered: true, uiChanged: false, focusChanged: true }, 'continue')) as Record<string, unknown>
    expect(String(guidanceFocused.next_guidance)).toContain('type_text')

    // V-3: Expanded IDE & form verbs route cleanly while negation guard remains symmetric
    for (const cmd of ['勾选记住密码选项', '展开左侧目录树', '填写用户名', '提交当前表单', '运行当前测试', '重命名这个文件', '切到终端标签']) {
      expect(isDirectStreamDesktopCommand(cmd)).toBe(true)
      expect(isSingleStepOmniFastActionCandidate(cmd)).toBe(true)
      expect(isOmniContinuationEligibleCommand(cmd)).toBe(true)
    }
    for (const neg of ['别勾选那个选项', '不要提交表单', '先别运行测试', '别展开菜单']) {
      expect(isNegatedSkydiveUtterance(neg)).toBe(true)
      expect(isDirectStreamDesktopCommand(neg)).toBe(false)
      expect(isSingleStepOmniFastActionCandidate(neg)).toBe(false)
    }

    // V-1: Staggered 220ms prefetch + early chatter wake on WebRTC awaiting_omni
    vi.useFakeTimers()
    try {
      const ctx = new Context()
      const captureFrame = vi.fn(async () => ({
        attachment: { attachmentId: 'att-pre' as never, mediaType: 'image/jpeg' as const, bytes: 1024, width: 1280, height: 720 },
        target: 'screen' as const,
        width: 1280,
        height: 720,
      }))
      ctx.provide('avenloDesktopPulse', {
        dispatchSkydiveOmniAction: vi.fn(),
        captureSkydiveInitialFrame: captureFrame,
      } as never)
      const dispatchDelegation = vi.fn()
      const fastPath = new SkydiveFastPathCoordinator({
        skydive: true,
        transport: 'aliyun-webrtc',
        sessionId: 's-prefetch-v1',
        hostCtx: ctx,
        provider: {
          kind: 'aliyun',
          callId: 'c-v1',
          transport: 'aliyun-webrtc',
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: async () => {},
        },
        sessionSignal: new AbortController().signal,
        isTerminated: () => false,
        isInputInactive: () => false,
        getActiveUtterance: () => undefined,
        getActiveCommandId: () => undefined,
        retireSkydiveCommand: () => {},
        bindDirectCommand: () => {},
        clearDirectCommand: () => {},
        discardDirectCommand: () => {},
        recordSpokenUser: () => {},
        emitWorking: () => {},
        settleListening: () => {},
        speakOmniAck: () => {},
        dispatchDelegation,
      })
      const utt = makeActiveUtterance('展开左侧目录树')
      fastPath.dispatchVerifiedOmniUtterance('item-v1', '展开左侧目录树', utt, undefined)
      expect(captureFrame).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(OMNI_FALLBACK_PREFETCH_DELAY_MS + 10)
      expect(captureFrame).toHaveBeenCalledTimes(1)
      expect(dispatchDelegation).not.toHaveBeenCalled()

      // Omni starts verbal chatter without any tool call -> wakes within 320ms instead of waiting full 2500ms!
      fastPath.handleProviderChatterStarted('item-v1')
      await vi.advanceTimersByTimeAsync(OMNI_CHATTER_NO_TOOL_GRACE_MS + 10)
      await Promise.resolve()
      expect(dispatchDelegation).toHaveBeenCalledTimes(1)
      expect(captureFrame).toHaveBeenCalledTimes(1)
      expect(dispatchDelegation.mock.calls[0]?.[3]).toMatchObject({ width: 1280, height: 720 })
      await ctx.fiber.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('Adversarial L4 Fixes & Tier-1 Speedups: enforces structural ZH/EN verb-negation symmetry, rejects late Omni tool calls during direct_stream, stops blind undefined-UI loops, and routes Enter/Backspace/Undo in <1ms Tier-1 reflex', async () => {
    // 1. Structural ZH/EN positive-vs-negation symmetry (S3-F1 & S3-F2 — Encode Lessons in Structure)
    const zhActionPhrases = [
      '选一下第一个', '选第二个', '取消勾选自动登录', '勾选同意', '展开目录', '收起面板', '折叠代码',
      '填写表单', '提交订单', '运行程序', '调试代码', '编译项目', '重命名文件', '跳转到定义', '切到终端', '置顶窗口', '聚焦输入框',
    ]
    for (const phrase of zhActionPhrases) {
      expect(isDirectStreamDesktopCommand(phrase), phrase).toBe(true)
      for (const negForm of [`别${phrase}`, `不要${phrase}`, `先别${phrase}`, `别帮我${phrase}`, `别再${phrase}`]) {
        expect(isNegatedSkydiveUtterance(negForm), negForm).toBe(true)
        expect(isDirectStreamDesktopCommand(negForm), negForm).toBe(false)
        expect(isSingleStepOmniFastActionCandidate(negForm), negForm).toBe(false)
        expect(isOmniContinuationEligibleCommand(negForm), negForm).toBe(false)
      }
    }
    for (const multiModNeg of [
      '别把文件重命名',
      '别再乱点',
      '别先帮我点击设置',
      '别再帮我打开Chrome',
      '别去把那个关掉',
      '别在设置里删除文件',
      '别给我把文件删除',
      '别在这里面点击',
      '别对着屏幕乱点',
      '别往上面滑',
      '别老点我',
      '打开浏览器，别点击广告',
    ]) {
      expect(isNegatedSkydiveUtterance(multiModNeg), multiModNeg).toBe(true)
      expect(isDirectStreamDesktopCommand(multiModNeg), multiModNeg).toBe(false)
      expect(isOmniContinuationEligibleCommand(multiModNeg), multiModNeg).toBe(false)
    }

    // Everyday Chinese compound nouns containing "别" must NOT falsely trigger negation.
    for (const affirmativeWithBie of [
      '帮我把识别打开',
      '把类别选中',
      '分别打开两个窗口',
      '点击识别按钮',
      '点击告别按钮',
      '点击区别选项',
      '帮我点击鉴别按钮',
      '点击辨别选项',
      '点击判别按钮',
      '点击甄别选项',
      '点击离别按钮',
      '把个别选项选中',
      '点击派别切换',
    ]) {
      expect(isNegatedSkydiveUtterance(affirmativeWithBie), affirmativeWithBie).toBe(false)
      expect(isDirectStreamDesktopCommand(affirmativeWithBie), affirmativeWithBie).toBe(true)
    }

    const enGerunds = [
      'clicking', 'pressing', 'typing', 'scrolling', 'deleting', 'sending', 'opening', 'closing',
      'selecting', 'choosing', 'checking', 'unchecking', 'expanding', 'collapsing', 'filling',
      'submitting', 'running', 'debugging', 'building', 'renaming', 'switching', 'focusing',
    ]
    for (const gerund of enGerunds) {
      const compound = `stop ${gerund} and click ok`
      expect(isNegatedSkydiveUtterance(compound), compound).toBe(true)
      expect(isDirectStreamDesktopCommand(compound), compound).toBe(false)
      expect(isSingleStepOmniFastActionCandidate(compound), compound).toBe(false)
      expect(isOmniContinuationEligibleCommand(compound), compound).toBe(false)
    }

    // 2. Mutating activation/undo commands remain gated behind visual review while non-mutating nav reflexes negate cleanly
    expect(classifySkydiveVoiceReflex('下一页')).toMatchObject({ kind: 'key', key: 'PageDown' })
    expect(classifySkydiveVoiceReflex('别按esc')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('回车')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('撤销')).toBeUndefined()

    // 3. S3-F4: Blind verification timeout increments noProgressCount and stops at 2 steps
    const scheduler = new SkydiveTaskScheduler()
    scheduler.beginTask({
      sessionId: 's-blind',
      callGeneration: 1,
      utteranceId: 'u-blind',
      utteranceText: '点击无响应窗口',
      sourceId: 'webrtc_video',
      allowContinuation: true,
      startedAt: 1_000,
    })
    scheduler.markExecuting('c-b1', 'click', 'r-b1', 1_010)
    expect(scheduler.recordStepOutcome({ inputDelivered: true }, 1_050)).toBe('continue')
    expect(scheduler.current?.noProgressCount).toBe(1)
    scheduler.markExecuting('c-b2', 'click', 'r-b2', 1_100)
    expect(scheduler.recordStepOutcome({ inputDelivered: true, focusChanged: false }, 1_150)).toBe('stop_no_progress')

    // 4. S3-F3: Late WebRTC Omni tool call arriving AFTER chatter fallback entered `direct_stream` MUST be rejected (`already_dispatched`)!
    vi.useFakeTimers()
    try {
      const ctx = new Context()
      const streamGate = Promise.withResolvers<{ readonly handled: boolean; readonly verifiedChange: boolean }>()
      const dispatchOmni = vi.fn(async () => ({ handled: true, inputDelivered: true, performed: 'click' }))
      const dispatchDirect = vi.fn(() => streamGate.promise)
      ctx.provide('avenloDesktopPulse', {
        dispatchSkydiveOmniAction: dispatchOmni,
        dispatchSkydiveDirectStream: dispatchDirect,
      } as never)
      const respondToFunctionCall = vi.fn()
      let activeCmd: MessageId | undefined
      const fastPath = new SkydiveFastPathCoordinator({
        skydive: true,
        transport: 'aliyun-webrtc',
        sessionId: 's-race-direct',
        hostCtx: ctx,
        provider: {
          kind: 'aliyun',
          callId: 'c-race',
          transport: 'aliyun-webrtc',
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: async () => {},
          respondToFunctionCall,
        },
        sessionSignal: new AbortController().signal,
        isTerminated: () => false,
        isInputInactive: () => false,
        getActiveUtterance: () => undefined,
        getActiveCommandId: () => activeCmd,
        retireSkydiveCommand: () => { activeCmd = undefined },
        bindDirectCommand: (id) => { activeCmd = id },
        clearDirectCommand: () => { activeCmd = undefined },
        discardDirectCommand: () => { activeCmd = undefined },
        recordSpokenUser: () => {},
        emitWorking: () => {},
        settleListening: () => {},
        speakOmniAck: () => {},
        dispatchDelegation: () => {},
      })
      const raceUtt = makeActiveUtterance('打开设置面板')
      fastPath.dispatchVerifiedOmniUtterance('item-race-3', '打开设置面板', raceUtt, undefined)
      fastPath.handleProviderChatterStarted('item-race-3')
      await vi.advanceTimersByTimeAsync(OMNI_CHATTER_NO_TOOL_GRACE_MS + 20)
      await Promise.resolve()
      expect(dispatchDirect).toHaveBeenCalledTimes(1)

      // Late Omni tool call arrives while direct_stream is actively running!
      fastPath.handleSkydiveFastAction('item-race-3', 'call-late-omni', { action: 'click', x: 500, y: 500 })
      expect(respondToFunctionCall).toHaveBeenCalledWith(
        'call-late-omni',
        expect.stringContaining('already_dispatched'),
      )
      expect(dispatchOmni).not.toHaveBeenCalled()

      streamGate.resolve({ handled: true, verifiedChange: true })
      await Promise.resolve()
      await ctx.fiber.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('Partial ASR Speculative Pre-Hover (Voice -> Observation): extracts clean click prefixes, blocks mid-sentence repairs/negations/questions, and clears speculation immediately on repair or barge-in', async () => {
    expect(extractSpeculativeClickTarget('点')).toBeUndefined()
    expect(extractSpeculativeClickTarget('点击')).toBeUndefined()
    expect(extractSpeculativeClickTarget('点击设')).toBeUndefined()
    expect(extractSpeculativeClickTarget('帮我点一下设置')).toEqual({
      kind: 'target',
      targetLabel: '设置',
      button: 'left',
      doubleClick: false,
    })
    expect(extractSpeculativeClickTarget('双击回收站')).toEqual({
      kind: 'target',
      targetLabel: '回收站',
      button: 'left',
      doubleClick: true,
    })
    expect(extractSpeculativeClickTarget('右键点击文件')).toEqual({
      kind: 'target',
      targetLabel: '文件',
      button: 'right',
      doubleClick: false,
    })
    expect(extractSpeculativeClickTarget('click settings button')).toEqual({
      kind: 'target',
      targetLabel: 'settings button',
      button: 'left',
      doubleClick: false,
    })
    expect(extractSpeculativeClickTarget('点击设置不对别点')).toEqual({ kind: 'abort' })
    expect(extractSpeculativeClickTarget('点确定，算了不要点')).toEqual({ kind: 'abort' })
    expect(extractSpeculativeClickTarget('click submit wait don\'t click')).toEqual({ kind: 'abort' })
    expect(extractSpeculativeClickTarget('设置按钮在哪里')).toBeUndefined()
    expect(extractSpeculativeClickTarget('点击右上角的设置')).toBeUndefined()

    const hostCtx = new Context()
    const speculateSkydiveTarget = vi.fn(async () => ({ armed: true }))
    const clearSkydiveSpeculation = vi.fn()
    const dispatchSkydiveReflexTarget = vi.fn()
    hostCtx.provide('avenloDesktopPulse', {
      speculateSkydiveTarget,
      clearSkydiveSpeculation,
      dispatchSkydiveReflexTarget,
      dispatchSkydiveOmniAction: vi.fn(async () => ({ handled: true, inputDelivered: true, performed: 'click' })),
    } as never)
    const built = makeFakeAgent('skydive-speculative-voice', hostCtx)
    let events!: VoiceProviderEvents
    const provider: VoiceProvider = {
      kind: 'aliyun',
      sessionOwned: false,
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, nextEvents) => {
        events = nextEvents
        return {
          kind: 'aliyun',
          callId: 'call-spec-1',
          transport: 'aliyun-webrtc',
          sessionOwned: false,
          connect: async () => { events.onEvent({ type: 'session.started', session: { id: 'call-spec-1' } }) },
          send: async () => {},
          sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, ctx: hostCtx, turnSettleMs: 0 })
    const call = await registry.start({ sessionId: 'skydive-speculative-voice', skydive: true })
    try {
      events.onEvent({ type: 'user.speech.started', itemId: 'utt-spec-1' })
      events.onEvent({ type: 'input_transcript.added', item: { itemId: 'utt-spec-1', text: '帮我点一下', snapshot: true } })
      expect(speculateSkydiveTarget).not.toHaveBeenCalled()

      events.onEvent({ type: 'input_transcript.added', item: { itemId: 'utt-spec-1', text: '帮我点一下设置', snapshot: true } })
      expect(speculateSkydiveTarget).toHaveBeenCalledTimes(1)
      expect(speculateSkydiveTarget).toHaveBeenLastCalledWith('skydive-speculative-voice', {
        utteranceId: 'utt-spec-1',
        targetLabel: '设置',
        button: 'left',
        doubleClick: false,
      })
      events.onEvent({ type: 'input_transcript.added', item: { itemId: 'utt-spec-1', text: '帮我点一下设置', snapshot: true } })
      expect(speculateSkydiveTarget).toHaveBeenCalledTimes(1)
      expect(dispatchSkydiveReflexTarget).not.toHaveBeenCalled()

      events.onEvent({ type: 'input_transcript.added', item: { itemId: 'utt-spec-1', text: '帮我点一下设置不对别点', snapshot: true } })
      expect(clearSkydiveSpeculation).toHaveBeenCalledWith('skydive-speculative-voice')
    } finally {
      await call.close()
      await hostCtx.fiber.dispose()
    }
  })

  it('C-3: responds with decision="complete" (not "continue") when requestToolContinuation declines', async () => {
    const ctx = new Context()
    const dispatchOmni = vi.fn(async () => ({
      handled: true,
      inputDelivered: true,
      performed: 'click',
      observedCursor: { x: 200, y: 200 },
      uiChanged: true,
      verificationSource: 'roi',
      activeWindow: '[chrome.exe] Browser',
      focusChanged: true,
    }))
    const pulseKey: string = 'avenloDesktopPulse'
    ctx.provide(pulseKey, { dispatchSkydiveOmniAction: dispatchOmni })

    const respondToFunctionCall = vi.fn()
    const requestToolContinuation = vi.fn(() => false)
    const provider: VoiceProviderSession = {
      kind: 'aliyun',
      callId: 'c-decline',
      transport: 'aliyun-webrtc',
      connect: async () => {},
      send: async () => {},
      sendAudio: async () => {},
      cancelSpeech: async () => {},
      close: async () => {},
      respondToFunctionCall,
      requestToolContinuation,
    }
    const fastPath = new SkydiveFastPathCoordinator({
      skydive: true,
      transport: 'aliyun-webrtc',
      sessionId: 'sess-decline',
      hostCtx: ctx,
      provider,
      sessionSignal: new AbortController().signal,
      isTerminated: () => false,
      isInputInactive: () => false,
      getActiveUtterance: () => undefined,
      getActiveCommandId: () => undefined,
      retireSkydiveCommand: () => {},
      bindDirectCommand: () => {},
      clearDirectCommand: () => {},
      discardDirectCommand: () => {},
      recordSpokenUser: () => {},
      emitWorking: () => {},
      settleListening: () => {},
      speakOmniAck: () => {},
      dispatchDelegation: vi.fn(),
    })

    try {
      const goal = '打开浏览器再点收藏夹'
      fastPath.dispatchVerifiedOmniUtterance('utt-dec-1', goal, makeActiveUtterance(goal), undefined)
      fastPath.handleSkydiveFastAction('utt-dec-1', 'call-dec-1', { action: 'click', x: 100, y: 200 })
      await vi.waitFor(() => { expect(requestToolContinuation).toHaveBeenCalledTimes(1) })
      await vi.waitFor(() => { expect(respondToFunctionCall).toHaveBeenCalledTimes(1) })

      const rawOutput = String(respondToFunctionCall.mock.calls[0]?.[1])
      expect(rawOutput).toContain('"decision":"complete"')
      expect(rawOutput).not.toContain('"decision":"continue"')
      const parsed = JSON.parse(rawOutput) as Record<string, unknown>
      expect(parsed.task_id).toBeTruthy()
      expect(parsed.step).toBe(1)
    } finally {
      fastPath.resetForInterruption('cancelled', true)
      await ctx.fiber.dispose()
    }
  })
})
