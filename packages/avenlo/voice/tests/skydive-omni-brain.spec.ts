import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ALIYUN_DESKTOP_ACTION_TOOL, ALIYUN_TOOL_NAME, ALIYUN_VOICE_END_CALL_TOOL, buildAliyunSessionUpdate } from '../src/aliyun/protocol.js'
import { AliyunToolCallTracker, dispatchSkydiveToolCall } from '../src/aliyun/skydive-tool-calls.js'
import { LiveCallRegistry } from '../src/controller.js'
import type { ActiveUtterance } from '../src/controller-helpers.js'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.js'
import { SkydiveOmniBrain } from '../src/skydive-omni-brain.js'
import {
  authorizeSkydiveQuickAction,
  isDestructiveQuickTarget,
  isExplicitVoiceHangupIntent,
  isNegatedForSkydiveReflex,
  isNegatedSkydiveUtterance,
} from '../src/skydive-reflex.js'
import { SkydiveRouter } from '../src/skydive-router.js'
import { UtteranceLifecycleMachine } from '../src/utterance-lifecycle.js'
import { VoiceTraceTracker } from '../src/voice-trace-tracker.js'
import { createTestAgent } from './test-doubles.js'

function makeUtterance(text: string): ActiveUtterance {
  const now = Date.now()
  return {
    id: 1,
    startedAt: now,
    text,
    dispatched: false,
    hasAsrFinal: true,
    hasToolDelegation: false,
    trace: { traceId: `trace-${text}`, turn: 1, createdAt: now, startedAt: now },
  }
}

describe('SkydiveOmniBrain (Omni-led tool admission)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('registers desktop_quick_action and updated voice_delegate_task only when skydive is true', () => {
    const skydiveUpdate = buildAliyunSessionUpdate({ skydive: true, instructions: 'sys' })
    const skydiveTools = (skydiveUpdate.session as { tools: Array<{ function: { name: string; description: string } }> }).tools
    expect(skydiveTools.map(t => t.function.name)).toEqual([
      ALIYUN_TOOL_NAME,
      ALIYUN_DESKTOP_ACTION_TOOL,
      ALIYUN_VOICE_END_CALL_TOOL,
    ])
    const stdUpdate = buildAliyunSessionUpdate({ skydive: false, instructions: 'sys' })
    const stdTools = (stdUpdate.session as { tools: Array<{ function: { name: string } }> }).tools
    expect(stdTools.map(t => t.function.name)).toEqual([ALIYUN_TOOL_NAME, ALIYUN_VOICE_END_CALL_TOOL])
  })

  it('executes safe desktop_quick_action for a verified utterance and returns done with continue=false', async () => {
    const hostCtx = new Context()
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: true }))
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey } as never)
    const lifecycle = new UtteranceLifecycleMachine()
    lifecycle.recordSpeechOrder('u1')
    lifecycle.markVerifiedSpeech('u1')
    const brain = new SkydiveOmniBrain({
      sessionId: 's1', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => 1, dispatchOmniTask: vi.fn(),
    })
    brain.onVerifiedFinal('u1', '往上', makeUtterance('往上'))

    const result = await brain.handleToolCall({
      callId: 'c1', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"ArrowUp"}', speechItemId: 'u1',
    })
    expect(result).toEqual({ output: '{"status":"input_sent"}', continue: false })
    expect(dispatchSkydiveReflexKey).toHaveBeenCalledWith('s1', {
      kind: 'key', key: 'ArrowUp', label: '上', traceId: 'trace-往上',
    })
    await hostCtx.fiber.dispose()
  })

  it('waits for late ASR final and rejects with zero OS calls after 1500ms timeout', async () => {
    vi.useFakeTimers()
    const hostCtx = new Context()
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: true }))
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey } as never)
    const lifecycle = new UtteranceLifecycleMachine()
    let seq = 0
    const brain = new SkydiveOmniBrain({
      sessionId: 's-wait', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => ++seq, dispatchOmniTask: vi.fn(),
    })

    // 1. Arrives before ASR final, then wakes once verified.
    lifecycle.recordSpeechOrder('u-late')
    const pendingOk = brain.handleToolCall({
      callId: 'c-late', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"scroll","direction":"down"}', speechItemId: 'u-late',
    })
    lifecycle.markVerifiedSpeech('u-late')
    brain.onVerifiedFinal('u-late', '往下滚', makeUtterance('往下滚'))
    await expect(pendingOk).resolves.toEqual({ output: '{"status":"input_sent"}', continue: false })
    expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1)

    // 2. Never verified within 1500ms -> rejected, 0 extra OS calls.
    lifecycle.recordSpeechOrder('u-ghost')
    const pendingTimeout = brain.handleToolCall({
      callId: 'c-ghost', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"ArrowLeft"}', speechItemId: 'u-ghost',
    })
    await vi.advanceTimersByTimeAsync(1_500)
    await expect(pendingTimeout).resolves.toEqual({
      output: '{"status":"rejected","reason":"no_verified_speech"}',
      continue: false,
    })
    expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1)
    await hostCtx.fiber.dispose()
  })

  it('rejects superseded utterances and calls with no user speech (prompt-injection guard)', async () => {
    const hostCtx = new Context()
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: true }))
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey } as never)
    const lifecycle = new UtteranceLifecycleMachine()
    const brain = new SkydiveOmniBrain({
      sessionId: 's-guard', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => 1, dispatchOmniTask: vi.fn(),
    })

    // No speech at all -> rejected.
    await expect(brain.handleToolCall({
      callId: 'c-none', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"ArrowUp"}',
    })).resolves.toEqual({ output: '{"status":"rejected","reason":"no_user_speech"}', continue: false })

    // Superseded by a newer *verified* utterance -> rejected immediately.
    lifecycle.recordSpeechOrder('u-old')
    lifecycle.recordSpeechOrder('u-new')
    lifecycle.markVerifiedSpeech('u-new')
    await expect(brain.handleToolCall({
      callId: 'c-old', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"ArrowUp"}', speechItemId: 'u-old',
    })).resolves.toEqual({ output: '{"status":"rejected","reason":"superseded"}', continue: false })
    expect(dispatchSkydiveReflexKey).not.toHaveBeenCalled()
    await hostCtx.fiber.dispose()
  })

  it('rejects unsafe keys (Enter) and destructive click targets (发送) with continue=true', async () => {
    const hostCtx = new Context()
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: true }))
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey } as never)
    const lifecycle = new UtteranceLifecycleMachine()
    lifecycle.recordSpeechOrder('u-safe')
    lifecycle.markVerifiedSpeech('u-safe')
    const brain = new SkydiveOmniBrain({
      sessionId: 's-unsafe', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => 1, dispatchOmniTask: vi.fn(),
    })
    brain.onVerifiedFinal('u-safe', '帮我确认一下', makeUtterance('帮我确认一下'))

    const unsafeRes = {
      output: '{"status":"rejected","reason":"unsafe_or_invalid","hint":"Explain briefly to the user; do not retry this tool."}',
      continue: true,
    }
    await expect(brain.handleToolCall({
      callId: 'c-enter', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"Enter"}', speechItemId: 'u-safe',
    })).resolves.toEqual(unsafeRes)

    for (const [id, args] of [
      ['c-send', '{"action":"click","name":"发送"}'],
      ['c-open-send', '{"action":"open","name":"发送"}'],
      ['c-spaced-send', '{"action":"click","name":"发 送"}'],
      ['c-tilde-send', '{"action":"click","name":"发~送"}'],
      ['c-dot-send', '{"action":"click","name":"发·送"}'],
      ['c-star-del', '{"action":"click","name":"删★除"}'],
      ['c-dash-confirm', '{"action":"click","name":"确—认"}'],
      ['c-ok', '{"action":"click","name":"确定"}'],
      ['c-allow', '{"action":"click","name":"允许"}'],
      ['c-en-del', '{"action":"click","name":"Delete"}'],
      ['c-checkout', '{"action":"click","name":"Checkout"}'],
    ] as const) {
      await expect(brain.handleToolCall({
        callId: id, name: ALIYUN_DESKTOP_ACTION_TOOL, args, speechItemId: 'u-safe',
      })).resolves.toEqual(unsafeRes)
    }

    expect(dispatchSkydiveReflexKey).not.toHaveBeenCalled()
    await hostCtx.fiber.dispose()
  })

  it('distinguishes verified (open) vs input_sent (click/key) with continue=false and never misreports denied', async () => {
    const hostCtx = new Context()
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: true }))
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey } as never)
    const lifecycle = new UtteranceLifecycleMachine()
    lifecycle.recordSpeechOrder('u-oc')
    lifecycle.markVerifiedSpeech('u-oc')
    const brain = new SkydiveOmniBrain({
      sessionId: 's-oc', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => 1, dispatchOmniTask: vi.fn(),
    })
    brain.onVerifiedFinal('u-oc', '打开设置并点击搜索', makeUtterance('打开设置并点击搜索'))

    await expect(brain.handleToolCall({
      callId: 'c-open', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"open","name":"设置"}', speechItemId: 'u-oc',
    })).resolves.toEqual({ output: '{"status":"verified"}', continue: false })
    await expect(brain.handleToolCall({
      callId: 'c-click', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"click","name":"搜索"}', speechItemId: 'u-oc',
    })).resolves.toEqual({ output: '{"status":"input_sent"}', continue: false })
    expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(2)
    await hostCtx.fiber.dispose()
  })

  it('forbids re-delegating or escalating an utterance after desktop input already mutated the OS', async () => {
    const hostCtx = new Context()
    const dispatchSkydiveReflexKey = vi.fn()
      .mockResolvedValueOnce({ handled: true })
      .mockResolvedValueOnce({ handled: false, reason: 'target_not_found' })
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey } as never)
    const dispatchOmniTask = vi.fn()
    const lifecycle = new UtteranceLifecycleMachine()
    lifecycle.recordSpeechOrder('u-once')
    lifecycle.markVerifiedSpeech('u-once')
    const brain = new SkydiveOmniBrain({
      sessionId: 's-once', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => 1, dispatchOmniTask,
    })
    brain.onVerifiedFinal('u-once', '下一页', makeUtterance('下一页'))

    await expect(brain.handleToolCall({
      callId: 'c-once-1', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"PageDown"}', speechItemId: 'u-once',
    })).resolves.toEqual({ output: '{"status":"input_sent"}', continue: false })
    // Follow-up voice_delegate_task on the same mutated utterance MUST be rejected (never double-executes PageDown).
    const dupDelegate = await brain.handleToolCall({
      callId: 'c-once-2', name: ALIYUN_TOOL_NAME, args: '{"text":"下一页"}', speechItemId: 'u-once',
    })
    expect(JSON.parse(dupDelegate.output)).toMatchObject({ status: 'rejected', reason: 'already_executed' })
    expect(dupDelegate.continue).toBe(false)
    // A second quick action returning target_not_found after step 1 mutated OS must NOT replay the raw utterance via Agent.
    const partial = await brain.handleToolCall({
      callId: 'c-once-3', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"click","name":"搜索"}', speechItemId: 'u-once',
    })
    expect(JSON.parse(partial.output)).toMatchObject({ status: 'partial_done', reason: 'already_executed' })
    expect(partial.continue).toBe(true)
    expect(dispatchOmniTask).not.toHaveBeenCalled()
    await hostCtx.fiber.dispose()
  })

  it('aborts a waiting tool call when its cloud response signal aborts and blocks desktop_quick_action on explicit user negation', async () => {
    const hostCtx = new Context()
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: true }))
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey } as never)
    const dispatchOmniTask = vi.fn()
    const lifecycle = new UtteranceLifecycleMachine()
    let seq = 0
    const brain = new SkydiveOmniBrain({
      sessionId: 's-neg-abort', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => ++seq, dispatchOmniTask,
    })

    // 1. Tool call awaiting ASR final is cancelled immediately when its cloud response signal aborts.
    lifecycle.recordSpeechOrder('u-wait-abort')
    const ctrl = new AbortController()
    const pending = brain.handleToolCall({
      callId: 'c-abort',
      name: ALIYUN_DESKTOP_ACTION_TOOL,
      args: '{"action":"key","key":"PageDown"}',
      speechItemId: 'u-wait-abort',
      responseId: 'resp-ab',
      signal: ctrl.signal,
    })
    ctrl.abort()
    await expect(pending).resolves.toEqual({ output: '{"status":"cancelled"}', continue: false })
    // Late ASR final arriving after cloud cancel must NOT retroactively execute the aborted tool call.
    lifecycle.markVerifiedSpeech('u-wait-abort')
    brain.onVerifiedFinal('u-wait-abort', '下一页', makeUtterance('下一页'))
    await Promise.resolve()
    expect(dispatchSkydiveReflexKey).not.toHaveBeenCalled()

    // 2. Explicit user negation blocks desktop_quick_action with continue:true so Omni answers verbally instead.
    for (const [idx, phrase] of [
      '不要翻页，只告诉我屏幕上写了什么',
      '先别点，我看一下',
      "don't scroll down",
    ].entries()) {
      const id = `u-neg-${String(idx)}`
      lifecycle.recordSpeechOrder(id)
      lifecycle.markVerifiedSpeech(id)
      brain.onVerifiedFinal(id, phrase, makeUtterance(phrase))
      const res = await brain.handleToolCall({
        callId: `c-neg-${String(idx)}`,
        name: ALIYUN_DESKTOP_ACTION_TOOL,
        args: '{"action":"key","key":"PageDown"}',
        speechItemId: id,
      })
      expect(JSON.parse(res.output)).toMatchObject({ status: 'rejected', reason: 'user_negated_action' })
      expect(res.continue).toBe(true)
    }
    expect(dispatchSkydiveReflexKey).not.toHaveBeenCalled()

    // 3. Complex conditional negation can still be delegated to the full Agent via voice_delegate_task.
    lifecycle.recordSpeechOrder('u-neg-del')
    lifecycle.markVerifiedSpeech('u-neg-del')
    brain.onVerifiedFinal('u-neg-del', '别点确认，帮我改成取消', makeUtterance('别点确认，帮我改成取消'))
    const delRes = await brain.handleToolCall({
      callId: 'c-neg-del',
      name: ALIYUN_TOOL_NAME,
      args: '{"text":"别点确认，帮我改成取消"}',
      speechItemId: 'u-neg-del',
    })
    expect(delRes).toEqual({ output: '{"status":"accepted"}', continue: false })
    expect(dispatchOmniTask).toHaveBeenCalledTimes(1)
    await hostCtx.fiber.dispose()
  })

  it('delegates voice_delegate_task with the raw ASR transcript (ignoring model paraphrase)', async () => {
    const hostCtx = new Context()
    const dispatchOmniTask = vi.fn()
    const lifecycle = new UtteranceLifecycleMachine()
    lifecycle.recordSpeechOrder('u-del')
    lifecycle.markVerifiedSpeech('u-del')
    const utterance = makeUtterance('帮我给张三发个消息说明天开会')
    const brain = new SkydiveOmniBrain({
      sessionId: 's-del', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => 1, dispatchOmniTask,
    })
    brain.onVerifiedFinal('u-del', '帮我给张三发个消息说明天开会', utterance)

    const res = await brain.handleToolCall({
      callId: 'c-del', name: ALIYUN_TOOL_NAME, args: '{"text":"model paraphrased version"}', speechItemId: 'u-del',
    })
    expect(res).toEqual({ output: '{"status":"accepted"}', continue: false })
    expect(dispatchOmniTask).toHaveBeenCalledWith('u-del', '帮我给张三发个消息说明天开会', utterance, 'omni_delegated', new Set(['u-del']))
    expect(lifecycle.getClaimLane('u-del')).toBe('agent')
    // Duplicate call on the same delegated utterance must be rejected.
    await expect(brain.handleToolCall({
      callId: 'c-del-2', name: ALIYUN_TOOL_NAME, args: '{"text":"retry"}', speechItemId: 'u-del',
    })).resolves.toEqual({ output: '{"status":"rejected","reason":"already_claimed"}', continue: false })
    // Stripped/missing speechItemId must NOT fall back to the previous admittedItemId.
    await expect(brain.handleToolCall({
      callId: 'c-no-id', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"ArrowUp"}',
    })).resolves.toEqual({ output: '{"status":"rejected","reason":"no_user_speech"}', continue: false })
    await hostCtx.fiber.dispose()
  })

  it('escalates to agent with reason omni_escalated when quick action returns delegate=true', async () => {
    const hostCtx = new Context()
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: false, reason: 'target_not_found' }))
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey } as never)
    const dispatchOmniTask = vi.fn()
    const lifecycle = new UtteranceLifecycleMachine()
    lifecycle.recordSpeechOrder('u-esc')
    lifecycle.markVerifiedSpeech('u-esc')
    const utterance = makeUtterance('点击设置')
    const brain = new SkydiveOmniBrain({
      sessionId: 's-esc', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => 7, dispatchOmniTask,
    })
    brain.onVerifiedFinal('u-esc', '点击设置', utterance)

    const res = await brain.handleToolCall({
      callId: 'c-esc', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"click","name":"设置"}', speechItemId: 'u-esc',
    })
    expect(res).toEqual({ output: '{"status":"escalated"}', continue: false })
    expect(lifecycle.getClaimLane('u-esc')).toBe('agent')
    expect(dispatchOmniTask).toHaveBeenCalledWith('u-esc', '点击设置', utterance, 'omni_escalated', new Set(['u-esc']))
    // Follow-up Omni calls on an already-escalated utterance must be rejected cleanly.
    await expect(brain.handleToolCall({
      callId: 'c-esc-2', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"ArrowUp"}', speechItemId: 'u-esc',
    })).resolves.toEqual({ output: '{"status":"rejected","reason":"already_claimed"}', continue: false })
    await hostCtx.fiber.dispose()
  })

  it('serializes three consecutive quick actions for the same utterance in order', async () => {
    const hostCtx = new Context()
    const order: string[] = []
    const gates: Array<PromiseWithResolvers<{ handled: boolean }>> = []
    const dispatchSkydiveReflexKey = vi.fn((_sid: string, req: { key?: string }) => {
      order.push(`start:${req.key}`)
      const g = Promise.withResolvers<{ handled: boolean }>()
      gates.push(g)
      return g.promise.then((r) => { order.push(`end:${req.key}`); return r })
    })
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey } as never)
    const lifecycle = new UtteranceLifecycleMachine()
    lifecycle.recordSpeechOrder('u-seq')
    lifecycle.markVerifiedSpeech('u-seq')
    const brain = new SkydiveOmniBrain({
      sessionId: 's-seq', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => 1, dispatchOmniTask: vi.fn(),
    })
    brain.onVerifiedFinal('u-seq', '上上左', makeUtterance('上上左'))

    const p1 = brain.handleToolCall({ callId: 'c1', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"ArrowUp"}', speechItemId: 'u-seq' })
    const p2 = brain.handleToolCall({ callId: 'c2', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"ArrowUp"}', speechItemId: 'u-seq' })
    const p3 = brain.handleToolCall({ callId: 'c3', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"ArrowLeft"}', speechItemId: 'u-seq' })

    await vi.waitFor(() => { expect(gates).toHaveLength(1) })
    gates[0]?.resolve({ handled: true })
    await vi.waitFor(() => { expect(gates).toHaveLength(2) })
    gates[1]?.resolve({ handled: true })
    await vi.waitFor(() => { expect(gates).toHaveLength(3) })
    gates[2]?.resolve({ handled: true })
    await Promise.all([p1, p2, p3])
    expect(order).toEqual(['start:ArrowUp', 'end:ArrowUp', 'start:ArrowUp', 'end:ArrowUp', 'start:ArrowLeft', 'end:ArrowLeft'])
    await hostCtx.fiber.dispose()
  })

  it('keeps stop/pause as local safety brake with cancelSpeech while non-brake directions wait for Omni tools', async () => {
    const hostCtx = new Context()
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: true }))
    const handleSkydivePlayControl = vi.fn(() => ({ handled: true, spokenAck: '已暂停。' }))
    hostCtx.provide('avenloDesktopPulse', {
      current: () => ({ enabled: true, category: 'coding', paused: false, continuousCategoryMs: 0 }),
      isLiveVisionActive: () => true,
      interruptForRedirect: vi.fn(() => true),
      dispatchSkydiveReflexKey,
      handleSkydivePlayControl,
    } as never)
    const built = createTestAgent('omni-led-brake')
    const cancelSpeech = vi.fn(async () => {})
    let providerEvents!: VoiceProviderEvents
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, ev) => {
        providerEvents = ev
        return {
          kind: 'aliyun', callId: 'c-omni-brake', transport: 'aliyun-webrtc', sessionOwned: false,
          connect: async () => {}, send: async () => {}, sendAudio: async () => {}, cancelSpeech, close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, ctx: hostCtx, turnSettleMs: 0 })
    const call = await registry.start({ sessionId: 'omni-led-brake', skydive: true })
    try {
      // "往上" executes immediately via local_reflex and rejects duplicate Omni tool call (zero double action).
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 'u-up' })
      providerEvents.onSpeechStopped?.('u-up')
      providerEvents.onFinalTranscript?.('u-up', '往上')
      await vi.waitFor(() => { expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1) })
      expect(built.followup).not.toHaveBeenCalled()

      const dupRes = await providerEvents.onSkydiveToolCall?.({
        callId: 'tc-1', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"ArrowUp"}', speechItemId: 'u-up',
      })
      expect(dupRes).toEqual({ output: '{"status":"rejected","reason":"already_claimed"}', continue: false })
      expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1)

      // "打开记事本" stays 100% Omni-led (waits for Omni desktop_quick_action).
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 'u-open' })
      providerEvents.onSpeechStopped?.('u-open')
      providerEvents.onFinalTranscript?.('u-open', '打开记事本')
      await new Promise(r => setTimeout(r, 20))
      expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1)
      const openRes = await providerEvents.onSkydiveToolCall?.({
        callId: 'tc-open', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"open","name":"记事本"}', speechItemId: 'u-open',
      })
      expect(openRes).toEqual({ output: '{"status":"verified"}', continue: false })
      expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(2)

      // "停" triggers immediate local play_control brake and cancels Omni speech.
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 'u-stop' })
      providerEvents.onFinalTranscript?.('u-stop', '停')
      await vi.waitFor(() => { expect(handleSkydivePlayControl).toHaveBeenCalledWith('omni-led-brake', 'pause') })
      expect(cancelSpeech).toHaveBeenCalled()
    } finally {
      await call.close()
      await hostCtx.fiber.dispose()
    }
  })

  it('dispatchSkydiveToolCall sends response.create strictly when continue is true', async () => {
    const sent: Record<string, unknown>[] = []
    const ack = new Set<string>()
    const events: VoiceProviderEvents = {
      onEvent: () => {}, onClose: () => {},
      onSkydiveToolCall: async call => call.callId === 'c-silent'
        ? { output: '{"status":"done"}', continue: false }
        : { output: '{"status":"rejected","reason":"unsafe_or_invalid"}', continue: true },
    }
    dispatchSkydiveToolCall({
      callId: 'c-silent', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"ArrowUp"}',
      acknowledgedCalls: ack, maxDedupSize: 16, events, send: (m) => { sent.push(m) }, warnLabel: 'test',
    })
    await vi.waitFor(() => { expect(sent).toHaveLength(1) })
    expect(sent[0]).toEqual({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'c-silent', output: '{"status":"done"}' } })

    dispatchSkydiveToolCall({
      callId: 'c-speak', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"Enter"}',
      acknowledgedCalls: ack, maxDedupSize: 16, events, send: (m) => { sent.push(m) }, warnLabel: 'test',
    })
    await vi.waitFor(() => { expect(sent).toHaveLength(3) })
    expect(sent[1]).toEqual({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'c-speak', output: '{"status":"rejected","reason":"unsafe_or_invalid"}' } })
    expect(sent[2]).toEqual({ type: 'response.create' })
  })

  it('does not let raw speech.started/noise block a verified utterance, and cancels in-flight calls once a newer utterance verifies', async () => {
    const hostCtx = new Context()
    const gate = Promise.withResolvers<{ handled: boolean }>()
    const dispatchSkydiveReflexKey = vi.fn(() => gate.promise)
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey } as never)
    const built = createTestAgent('omni-noise-guard')
    let events!: VoiceProviderEvents
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, ev) => {
        events = ev
        return {
          kind: 'aliyun', callId: 'c-noise', transport: 'aliyun-websocket', sessionOwned: false,
          connect: async () => {}, send: async () => {}, sendAudio: async () => {}, cancelSpeech: async () => {}, close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, ctx: hostCtx, turnSettleMs: 0 })
    const call = await registry.start({ sessionId: 'omni-noise-guard', skydive: true })
    try {
      // (a) Raw speech.started + noise transcript before tool call must NOT block execution.
      events.onEvent({ type: 'user.speech.started', itemId: 'u-real' })
      events.onFinalTranscript?.('u-real', '点击设置')
      events.onEvent({ type: 'user.speech.started', itemId: 'u-noise' })
      events.onFinalTranscript?.('u-noise', '嗯')
      const inFlight = events.onSkydiveToolCall?.({
        callId: 'tc-real', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"click","name":"设置"}', speechItemId: 'u-real',
      })
      await vi.waitFor(() => { expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1) })

      // (b) An unverified newer speech item does NOT reject; once it verifies, the old in-flight call resolves cancelled.
      events.onEvent({ type: 'user.speech.started', itemId: 'u-newer' })
      events.onFinalTranscript?.('u-newer', '打开记事本')
      gate.resolve({ handled: true })
      await expect(inFlight).resolves.toEqual({ output: '{"status":"cancelled"}', continue: false })
    } finally {
      await call.close()
      await hostCtx.fiber.dispose()
    }
  })

  it('keeps an unresolved newer speech item from rejecting an older admitted call before verification', async () => {
    const hostCtx = new Context()
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: true }))
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey } as never)
    const lifecycle = new UtteranceLifecycleMachine()
    lifecycle.recordSpeechOrder('u-1')
    lifecycle.markVerifiedSpeech('u-1')
    lifecycle.recordSpeechOrder('u-2')
    const brain = new SkydiveOmniBrain({
      sessionId: 's-unverified', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => 1, dispatchOmniTask: vi.fn(),
    })
    brain.onVerifiedFinal('u-1', '往下', makeUtterance('往下'))
    await expect(brain.handleToolCall({
      callId: 'c-1', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"ArrowDown"}', speechItemId: 'u-1',
    })).resolves.toEqual({ output: '{"status":"input_sent"}', continue: false })

    // Verified newer speech supersedes an in-flight call even before onVerifiedFinal fires (e.g. settle window / greeting).
    const gate = Promise.withResolvers<{ handled: boolean; reason?: string }>()
    dispatchSkydiveReflexKey.mockImplementationOnce(() => gate.promise)
    const dispatchOmniTask = vi.fn()
    const brain2 = new SkydiveOmniBrain({
      sessionId: 's-settle-cancel', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => 2, dispatchOmniTask,
    })
    lifecycle.recordSpeechOrder('u-3')
    lifecycle.markVerifiedSpeech('u-3')
    brain2.onVerifiedFinal('u-3', '点击设置', makeUtterance('点击设置'))
    const inFlight = brain2.handleToolCall({
      callId: 'c-3', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"click","name":"设置"}', speechItemId: 'u-3',
    })
    await vi.waitFor(() => { expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(2) })
    lifecycle.recordSpeechOrder('u-4')
    lifecycle.markVerifiedSpeech('u-4')
    gate.resolve({ handled: false, reason: 'target_not_found' })
    await expect(inFlight).resolves.toEqual({ output: '{"status":"cancelled"}', continue: false })
    expect(dispatchOmniTask).not.toHaveBeenCalled()
    await hostCtx.fiber.dispose()
  })

  it('wakes s1 tool waiters across merged multi-segment ASR, preserves s1 prefetch, and ignores greetings mid-flight', async () => {
    vi.useFakeTimers()
    const hostCtx = new Context()
    const frame = {
      target: 'screen' as const,
      attachment: { attachmentId: 'merged-att', mediaType: 'image/jpeg' as const, bytes: 16, width: 1280, height: 720, name: 'm.jpg' },
      captureMs: 5,
    }
    const captureSkydiveInitialFrame = vi.fn(async () => frame)
    const interruptForRedirect = vi.fn(() => true)
    const releaseSkydiveLease = vi.fn()
    const gate = Promise.withResolvers<{ handled: boolean }>()
    const dispatchSkydiveReflexKey = vi.fn(() => gate.promise)
    hostCtx.provide('avenloDesktopPulse', {
      current: () => ({ enabled: true, category: 'coding', paused: false, continuousCategoryMs: 0 }),
      isLiveVisionActive: () => true,
      interruptForRedirect,
      releaseSkydiveLease,
      captureSkydiveInitialFrame,
      dispatchSkydiveReflexKey,
    } as never)
    const built = createTestAgent('omni-merged-and-greet')
    const inboxRemoveSpy = vi.spyOn(built.agent.inbox, 'remove')
    let events!: VoiceProviderEvents
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, ev) => {
        events = ev
        return {
          kind: 'aliyun', callId: 'c-mg', transport: 'aliyun-websocket', sessionOwned: false,
          connect: async () => {}, send: async () => {}, sendAudio: async () => {}, cancelSpeech: async () => {}, close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, ctx: hostCtx, turnSettleMs: 60 })
    const call = await registry.start({ sessionId: 'omni-merged-and-greet', skydive: true, shareScreen: true })
    const transcripts: Array<{ role: string; text: string; final: boolean }> = []
    const off = call.subscribe((ev) => {
      if (ev.type === 'transcript' && ev.transcript) transcripts.push(ev.transcript)
    })
    try {
      // 1a. Multi-segment merge: user.speech.started('s2') + s2 speech_stopped + s2 final arrives BEFORE s1 tool call
      // during turnSettleMs -> canonicalId resolves to s2 (not falsely superseded), s2 speech_stopped re-grants Omni playback,
      // and s1 prefetch is preserved & consumed without re-capturing.
      events.onEvent({ type: 'user.speech.started', itemId: 's1' })
      events.onSpeechStopped?.('s1')
      events.onFinalTranscript?.('s1', '打开')
      events.onEvent({ type: 'user.speech.started', itemId: 's2' })
      events.onSpeechStopped?.('s2')
      events.onFinalTranscript?.('s2', '浏览器')
      const capturesBeforeDispatch = captureSkydiveInitialFrame.mock.calls.length
      const pendingS1 = events.onSkydiveToolCall?.({
        callId: 'tc-s1', name: ALIYUN_TOOL_NAME, args: '{"text":"打开"}', speechItemId: 's1',
      })
      await vi.advanceTimersByTimeAsync(120)
      await expect(pendingS1).resolves.toMatchObject({ output: '{"status":"accepted"}', continue: false })
      await vi.waitFor(() => { expect(built.followup).toHaveBeenCalledTimes(1) })
      expect(JSON.stringify(built.followup.mock.calls[0])).toContain('<input>打开浏览器</input>')
      expect(captureSkydiveInitialFrame).toHaveBeenCalledTimes(capturesBeforeDispatch)

      // 1b. Non-delegated merged turn (q1+q2) admits Omni direct screen answer because q2 speech_stopped re-granted playback.
      events.onEvent({ type: 'user.speech.started', itemId: 'q1' })
      events.onSpeechStopped?.('q1')
      events.onFinalTranscript?.('q1', '帮我看看')
      events.onEvent({ type: 'user.speech.started', itemId: 'q2' })
      events.onSpeechStopped?.('q2')
      events.onFinalTranscript?.('q2', '屏幕上是什么')
      await vi.advanceTimersByTimeAsync(120)
      events.onEvent({ type: 'turn.created', turn: { role: 'assistant', transcript: '屏幕上是浏览器窗口。' }, responseId: 'r-merged' })
      events.onEvent({ type: 'turn.done', turn: { role: 'assistant', transcript: '屏幕上是浏览器窗口。' }, responseId: 'r-merged' })
      expect(transcripts.some(t => t.role === 'assistant' && t.text.includes('浏览器窗口'))).toBe(true)

      // 1a-bis. When a split ASR segment p2 arrives without a new speech_started, p1's prefetched frame survives
      // resetForInterruption(preserveIds) and is consumed via prefetchAliasIds with zero re-captures.
      const capturesBeforeP1 = captureSkydiveInitialFrame.mock.calls.length
      events.onEvent({ type: 'user.speech.started', itemId: 'p1' })
      events.onSpeechStopped?.('p1')
      events.onFinalTranscript?.('p1', '帮我查一下')
      const capturesAfterP1 = captureSkydiveInitialFrame.mock.calls.length
      expect(capturesAfterP1).toBe(capturesBeforeP1 + 1)
      events.onFinalTranscript?.('p2', '明天天气')
      const pendingP1 = events.onSkydiveToolCall?.({
        callId: 'tc-p1', name: ALIYUN_TOOL_NAME, args: '{"text":"查天气"}', speechItemId: 'p1',
      })
      await vi.advanceTimersByTimeAsync(120)
      await expect(pendingP1).resolves.toMatchObject({ output: '{"status":"accepted"}', continue: false })
      await vi.waitFor(() => { expect(built.followup).toHaveBeenCalledTimes(2) })
      expect(captureSkydiveInitialFrame).toHaveBeenCalledTimes(capturesAfterP1)

      // 1c. Post-commit alias m1 is admitted after m1+m2 merge, while newer s3 properly supersedes m1/m2.

      events.onEvent({ type: 'user.speech.started', itemId: 'm1' })
      events.onSpeechStopped?.('m1')
      events.onFinalTranscript?.('m1', '点一下')
      events.onEvent({ type: 'user.speech.started', itemId: 'm2' })
      events.onSpeechStopped?.('m2')
      events.onFinalTranscript?.('m2', '往上')
      await vi.advanceTimersByTimeAsync(120)
      const postCommitAlias = events.onSkydiveToolCall?.({
        callId: 'tc-m1', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"ArrowUp"}', speechItemId: 'm1',
      })
      await vi.waitFor(() => { expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1) })
      gate.resolve({ handled: true })
      await expect(postCommitAlias).resolves.toEqual({ output: '{"status":"input_sent"}', continue: false })

      // Newer s3 command supersedes m1/m2 cleanly.
      events.onEvent({ type: 'user.speech.started', itemId: 's3' })
      events.onFinalTranscript?.('s3', '点击菜单')
      await expect(events.onSkydiveToolCall?.({
        callId: 'tc-stale-m1', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"ArrowUp"}', speechItemId: 'm1',
      })).resolves.toEqual({ output: '{"status":"rejected","reason":"superseded"}', continue: false })

      // 2. Greeting ("在吗") while an Omni quick action is in flight must NOT cancel it or fire interruptForRedirect.
      interruptForRedirect.mockClear()
      const gate2 = Promise.withResolvers<{ handled: boolean }>()
      dispatchSkydiveReflexKey.mockImplementationOnce(() => gate2.promise)
      events.onEvent({ type: 'user.speech.started', itemId: 'u-act' })
      events.onFinalTranscript?.('u-act', '点击设置')
      await vi.advanceTimersByTimeAsync(100)
      const inFlight = events.onSkydiveToolCall?.({
        callId: 'tc-act', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"click","name":"设置"}', speechItemId: 'u-act',
      })
      await vi.waitFor(() => { expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(2) })
      events.onEvent({ type: 'user.speech.started', itemId: 'u-hi' })
      events.onFinalTranscript?.('u-hi', '在吗')
      await vi.advanceTimersByTimeAsync(100)
      expect(interruptForRedirect).not.toHaveBeenCalled()
      gate2.resolve({ handled: true })
      await expect(inFlight).resolves.toEqual({ output: '{"status":"input_sent"}', continue: false })

      // 3. New real command arriving while a quick action is in flight MUST trigger interruptForRedirect to abort OS prep.
      const gate3 = Promise.withResolvers<{ handled: boolean; reason?: string }>()
      dispatchSkydiveReflexKey.mockImplementationOnce(() => gate3.promise)
      events.onEvent({ type: 'user.speech.started', itemId: 'u-old-click' })
      events.onSpeechStopped?.('u-old-click')
      events.onFinalTranscript?.('u-old-click', '点击设置')
      await vi.advanceTimersByTimeAsync(100)
      const oldClick = events.onSkydiveToolCall?.({
        callId: 'tc-old-click', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"click","name":"设置"}', speechItemId: 'u-old-click',
      })
      await vi.waitFor(() => { expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(3) })
      events.onEvent({ type: 'user.speech.started', itemId: 'u-new-open' })
      events.onFinalTranscript?.('u-new-open', '改成打开记事本')
      expect(interruptForRedirect).toHaveBeenCalledTimes(1)
      gate3.resolve({ handled: false, reason: 'control_stopped' })
      await expect(oldClick).resolves.toEqual({ output: '{"status":"cancelled"}', continue: false })

      // 4. When resp-1 already spoke before a denied tool returns continue:true, resp-2 explanation is still admitted.
      events.onEvent({ type: 'user.speech.started', itemId: 'u-deny' })
      events.onSpeechStopped?.('u-deny')
      events.onFinalTranscript?.('u-deny', '帮我按回车')
      await vi.advanceTimersByTimeAsync(100)
      events.onEvent({ type: 'turn.created', turn: { role: 'assistant', transcript: '好的' }, responseId: 'r-deny-1' })
      events.onEvent({ type: 'turn.done', turn: { role: 'assistant', transcript: '好的' }, responseId: 'r-deny-1' })
      const denyRes = await events.onSkydiveToolCall?.({
        callId: 'tc-deny', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"Enter"}', speechItemId: 'u-deny',
      })
      expect(denyRes?.continue).toBe(true)
      events.onEvent({ type: 'turn.created', turn: { role: 'assistant', transcript: '快捷操作不支持直接回车。' }, responseId: 'r-deny-2' })
      events.onEvent({ type: 'turn.done', turn: { role: 'assistant', transcript: '快捷操作不支持直接回车。' }, responseId: 'r-deny-2' })
      expect(transcripts.some(t => t.role === 'assistant' && t.text.includes('不支持直接回车'))).toBe(true)

      // 4b. Dropped noise utterance clears activeUtterance so the next real command gets a fresh createdAtMs (post-revoke recovery).
      events.onEvent({ type: 'user.speech.started', itemId: 'u-noise-ts' })
      events.onSpeechStopped?.('u-noise-ts')
      events.onFinalTranscript?.('u-noise-ts', '嗯')
      await vi.advanceTimersByTimeAsync(500)
      const afterNoiseAt = Date.now()
      const followupsBeforeNoiseRecovery = built.followup.mock.calls.length
      events.onEvent({ type: 'user.speech.started', itemId: 'u-fresh-ts' })
      events.onSpeechStopped?.('u-fresh-ts')
      events.onFinalTranscript?.('u-fresh-ts', '帮我把文件保存到桌面')
      await vi.advanceTimersByTimeAsync(100)
      await expect(events.onSkydiveToolCall?.({
        callId: 'tc-fresh-ts', name: ALIYUN_TOOL_NAME, args: '{"text":"保存文件"}', speechItemId: 'u-fresh-ts',
      })).resolves.toMatchObject({ output: '{"status":"accepted"}', continue: false })
      await vi.waitFor(() => { expect(built.followup).toHaveBeenCalledTimes(followupsBeforeNoiseRecovery + 1) })
      const freshSource = (built.followup.mock.calls.at(-1)?.[0] as { source?: { createdAtMs?: number } } | undefined)?.source
      expect(freshSource?.createdAtMs).toBeGreaterThanOrEqual(afterNoiseAt)

      // 5. Closing the call retires the active skydiveCommand (removing its inbox message BEFORE resetForClose) and releases lease.
      const lastDelegatedId = built.followup.mock.calls.at(-1)?.[0]?.id
      inboxRemoveSpy.mockClear()
      await call.close()
      expect(inboxRemoveSpy).toHaveBeenCalledWith(lastDelegatedId)
      expect(releaseSkydiveLease).toHaveBeenCalledWith('omni-merged-and-greet')
    } finally {
      off()
      await call.close()
      await hostCtx.fiber.dispose()
    }
  })

  it('forwards call.signal into dispatchSkydiveReflexKey and enforces hardened Chinese/English negation guard without false positives', async () => {
    const hostCtx = new Context()
    let seenSignal: AbortSignal | undefined
    const gate = Promise.withResolvers<{ handled: boolean; reason?: string }>()
    const dispatchSkydiveReflexKey = vi.fn((_sid: string, _req: unknown, signal?: AbortSignal) => {
      seenSignal = signal
      signal?.addEventListener('abort', () => { gate.resolve({ handled: false, reason: 'control_stopped' }) }, { once: true })
      return gate.promise
    })
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey } as never)
    const lifecycle = new UtteranceLifecycleMachine()
    lifecycle.recordSpeechOrder('u-sig')
    lifecycle.markVerifiedSpeech('u-sig')
    const brain = new SkydiveOmniBrain({
      sessionId: 's-sig', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => 1, dispatchOmniTask: vi.fn(),
    })
    brain.onVerifiedFinal('u-sig', '点击设置', makeUtterance('点击设置'))
    const ctrl = new AbortController()
    const pending = brain.handleToolCall({
      callId: 'c-sig',
      name: ALIYUN_DESKTOP_ACTION_TOOL,
      args: '{"action":"click","name":"设置"}',
      speechItemId: 'u-sig',
      responseId: 'r-sig',
      signal: ctrl.signal,
    })
    await vi.waitFor(() => { expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1) })
    expect(seenSignal).toBe(ctrl.signal)
    expect(seenSignal?.aborted).toBe(false)
    ctrl.abort()
    await expect(pending).resolves.toEqual({ output: '{"status":"cancelled"}', continue: false })
    await hostCtx.fiber.dispose()

    // Full negation FN matrix (every explicit prohibition must block desktop_quick_action).
    for (const phrase of [
      '不要翻页，只告诉我屏幕上写了什么', '先别点，我看一下', "don't scroll down", '别按上', '千万别按esc',
      '别去点', '别去打开微信', '别给我点发送', '别帮我按上', '别往下滚', '别往上滑', '别再往下滚',
      '别乱点', '别乱动', '别乱按', '别开', '别关', '别翻下一页', '停止操作，我来看', '停止点那个',
      '不需要点', '用不着点', '没让你点', '没叫你打开', '不是让你点', '不是要打开微信', '我不想打开微信',
      '我没说要打开', '取消操作', '算了', '那算了', 'not now', 'stop clicking', 'stop opening chrome',
      'stop scrolling', 'skip that', 'hold off on clicking', 'please no', 'wait no', 'no need to click',
      "don't touch it", 'do not open chrome', 'never click that',
      '打开别点', '打开不要点发送', '别再给我去点发送', '别给我再乱点',
      'do not submit', "don't submit", "don't navigate", 'never execute that', 'never mind',
      'cancel that', 'abort that', 'no, click cancel',
      "don't actually open Chrome", 'do not ever open Chrome', "I don't want to click cancel", '别特么打开微信',
    ]) {
      expect(isNegatedSkydiveUtterance(phrase), `expected negated: ${phrase}`).toBe(true)
    }

    // Full negation FP matrix (idioms, target names, and self-corrections must NOT be falsely blocked).
    for (const phrase of [
      '不用谢，帮我打开微信', '不用担心，点击确定', '不要怕，打开微信', '打开不要钱的软件',
      '点击别动按钮', '打开算了么', '算了，还是打开记事本吧', "打开don't starve",
      '打开微信', '点击设置', '下一页', '往下滚', 'open chrome', 'scroll down',
    ]) {
      expect(isNegatedSkydiveUtterance(phrase), `expected non-negated: ${phrase}`).toBe(false)
    }

    // Compound corrective utterances allow ONLY the non-conflicting trailing affirmative action while rejecting negated ones.
    expect(isNegatedForSkydiveReflex('不要打开微信，打开 QQ。', { kind: 'open', name: 'QQ', label: 'QQ' })).toBe(false)
    expect(isNegatedForSkydiveReflex('不要打开微信，打开 QQ。', { kind: 'open', name: '微信', label: '微信' })).toBe(true)
    expect(isNegatedForSkydiveReflex('别打开Chrome，而是Edge', { kind: 'open', name: 'Edge', label: 'Edge' })).toBe(false)
    expect(isNegatedForSkydiveReflex('别开微信，开QQ', { kind: 'open', name: 'QQ', label: 'QQ' })).toBe(false)
    expect(isNegatedForSkydiveReflex('先别往下翻，往上翻一页。', { kind: 'key', key: 'PageUp', label: '上一页' })).toBe(false)
    expect(isNegatedForSkydiveReflex('先别往下翻，往上翻一页。', { kind: 'key', key: 'PageDown', label: '下一页' })).toBe(true)
    expect(isNegatedForSkydiveReflex('别按上，按一下下', { kind: 'key', key: 'ArrowDown', label: '下' })).toBe(false)
    expect(isNegatedForSkydiveReflex("don't scroll down, scroll up", { kind: 'scroll', deltaY: 4, label: '向上滚动' })).toBe(false)
    expect(isNegatedForSkydiveReflex("don't scroll down, scroll up", { kind: 'scroll', deltaY: -4, label: '向下滚动' })).toBe(true)
    expect(isNegatedForSkydiveReflex('no, click cancel', { kind: 'click', name: 'cancel', label: 'cancel' })).toBe(false)
    expect(isNegatedForSkydiveReflex('no, click cancel', { kind: 'key', key: 'PageDown', label: '下一页' })).toBe(true)
    // Pure prohibitions, trailing questions (with or without ?), conditionals, and trailing negations remain strictly blocked.
    expect(isNegatedForSkydiveReflex('不要翻页，上面写了什么', { kind: 'key', key: 'ArrowUp', label: '上' })).toBe(true)
    expect(isNegatedForSkydiveReflex('不要打开微信，QQ 怎么样？', { kind: 'open', name: 'QQ', label: 'QQ' })).toBe(true)
    expect(isNegatedForSkydiveReflex('别打开微信，打开记事本？', { kind: 'open', name: '记事本', label: '记事本' })).toBe(true)
    expect(isNegatedForSkydiveReflex("don't open Chrome, open Edge?", { kind: 'open', name: 'Edge', label: 'Edge' })).toBe(true)
    expect(isNegatedForSkydiveReflex('先别打开微信，可以打开QQ吗？', { kind: 'open', name: 'QQ', label: 'QQ' })).toBe(true)
    expect(isNegatedForSkydiveReflex('不要打开记事本，除非打开计算器', { kind: 'open', name: '计算器', label: '计算器' })).toBe(true)
    expect(isNegatedForSkydiveReflex('别打开微信，你打开QQ的话会卡', { kind: 'open', name: 'QQ', label: 'QQ' })).toBe(true)
    expect(isNegatedForSkydiveReflex('打开微信，算了别开了', { kind: 'open', name: '微信', label: '微信' })).toBe(true)

    // Destructive target on compound utterance reports unsafe_or_invalid (not misleading user_negated_action).
    const hostCtx2 = new Context()
    const lc2 = new UtteranceLifecycleMachine()
    lc2.recordSpeechOrder('u-dest')
    lc2.markVerifiedSpeech('u-dest')
    const brain2 = new SkydiveOmniBrain({
      sessionId: 's-dest', hostCtx: hostCtx2, lifecycle: lc2,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => 1, dispatchOmniTask: vi.fn(),
    })
    brain2.onVerifiedFinal('u-dest', '别点取消，点确定', makeUtterance('别点取消，点确定'))
    const destRes = await brain2.handleToolCall({
      callId: 'c-dest', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"click","name":"确定"}', speechItemId: 'u-dest',
    })
    expect(JSON.parse(destRes.output)).toMatchObject({ status: 'rejected', reason: 'unsafe_or_invalid' })
    await hostCtx2.fiber.dispose()
  })

  it('retains tool-call AbortController through deferred initial-frame capture until cancelled or settled', async () => {
    const hostCtx = new Context()
    const frameGate = Promise.withResolvers<undefined>()
    let seenCaptureSignal: AbortSignal | undefined
    hostCtx.provide('avenloDesktopPulse', {
      captureSkydiveInitialFrame: vi.fn((_sid: string, sig?: AbortSignal) => {
        seenCaptureSignal = sig
        return frameGate.promise
      }),
    } as never)

    const lifecycle = new UtteranceLifecycleMachine()
    lifecycle.recordSpeechOrder('u-hold')
    lifecycle.markVerifiedSpeech('u-hold')
    const dispatchDelegation = vi.fn()
    const router = new SkydiveRouter({
      skydive: true,
      sessionId: 'sess-hold',
      hostCtx,
      sessionSignal: new AbortController().signal,
      lifecycle,
      isTerminated: () => false,
      isInputInactive: () => false,
      isAgentRunning: () => false,
      emitRoute: () => {},
      recordReflexRequest: () => {},
      recordReflexAck: () => {},
      speakAck: () => {},
      dispatchDelegation,
    })
    const brain = new SkydiveOmniBrain({
      sessionId: 'sess-hold',
      hostCtx,
      lifecycle,
      isTerminated: () => false,
      isInputInactive: () => false,
      isHangupPending: () => false,
      bumpSeq: () => router.bumpSeq(),
      dispatchOmniTask: (id, content, utterance, reason, aliases, sig) =>
        router.dispatchOmniTask(id, content, utterance, reason, aliases, sig),
    })
    brain.onVerifiedFinal('u-hold', '打开浏览器并搜索最新新闻', makeUtterance('打开浏览器并搜索最新新闻'))

    const sent: Array<Record<string, unknown>> = []
    const tracker = new AliyunToolCallTracker()
    const host = {
      skydive: true,
      warnLabel: 'test-hold',
      speechSeq: 1,
      currentVisibleResponseId: () => 'resp-hold-1',
      isCancelledPayload: () => false,
      resolveSpeechItemId: () => 'u-hold',
      send: (payload: Record<string, unknown>) => { sent.push(payload) },
      requestResponseCreate: vi.fn(),
      events: {
        onEvent: vi.fn(),
        onClose: vi.fn(),
        onSkydiveToolCall: (call: Parameters<SkydiveOmniBrain['handleToolCall']>[0]) => brain.handleToolCall(call),
      },
    }

    tracker.handleFunctionCall({
      call_id: 'call-hold-1',
      name: ALIYUN_TOOL_NAME,
      arguments: '{"text":"打开浏览器"}',
      response_id: 'resp-hold-1',
    }, host)

    await vi.waitFor(() => {
      expect(sent.some(p => p.type === 'conversation.item.create')).toBe(true)
    })
    expect(seenCaptureSignal?.aborted).toBe(false)
    expect(dispatchDelegation).not.toHaveBeenCalled()

    // Cancel AFTER function_call_output was sent, BEFORE frame capture resolves.
    tracker.flushFunctionCalls('resp-hold-1', { status: 'cancelled' }, true, true, host.send, host.warnLabel)
    expect(seenCaptureSignal?.aborted).toBe(true)

    frameGate.resolve(undefined)
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(dispatchDelegation).not.toHaveBeenCalled()

    // Verify tracker bucket cleaned up cleanly and a fresh call on a new response succeeds.
    lifecycle.recordSpeechOrder('u-hold-2')
    lifecycle.markVerifiedSpeech('u-hold-2')
    brain.onVerifiedFinal('u-hold-2', '点击设置', makeUtterance('点击设置'))
    tracker.handleFunctionCall({
      call_id: 'call-hold-2',
      name: ALIYUN_TOOL_NAME,
      arguments: '{"text":"点击设置"}',
      response_id: 'resp-hold-2',
    }, { ...host, resolveSpeechItemId: () => 'u-hold-2', currentVisibleResponseId: () => 'resp-hold-2' })
    await vi.waitFor(() => { expect(dispatchDelegation).toHaveBeenCalledTimes(1) })

    await hostCtx.fiber.dispose()
  })

  it('binds controlEpoch at user.speech.started so post-onset revoke blocks quick action and stamps stale epoch on delegation', async () => {
    vi.useFakeTimers()
    const hostCtx = new Context()
    let epoch = 5
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: true, verified: true }))
    hostCtx.provide('avenloDesktopPulse', {
      currentSkydiveControlEpoch: () => epoch,
      dispatchSkydiveReflexKey,
      prewarmSkydivePerception: vi.fn(),
    } as never)

    let events!: VoiceProviderEvents
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, ev) => {
        events = ev
        return {
          kind: 'aliyun', callId: 'call-epoch', transport: 'aliyun-websocket',
          connect: async () => {}, send: async () => {}, sendAudio: async () => {},
          cancelSpeech: async () => {}, close: async () => {},
        }
      },
    }

    const built = createTestAgent('sess-epoch')
    const registry = new LiveCallRegistry(() => built.agent, {
      aliyun: provider, ctx: hostCtx, turnSettleMs: 100, turnContinuationMs: 500,
    })
    const call = await registry.start({ sessionId: 'sess-epoch', skydive: true })
    try {
      events.onEvent({ type: 'session.started', session: { id: 's1' } })
      // Speech starts at epoch 5.
      events.onEvent({ type: 'user.speech.started', itemId: 'u-epoch-1' })
      // Hard revoke bumps epoch to 6 BEFORE final transcript arrives at a later timestamp.
      await vi.advanceTimersByTimeAsync(200)
      epoch = 6
      events.onSpeechStopped?.('u-epoch-1')
      events.onFinalTranscript?.('u-epoch-1', '打开微信并帮我查看消息')
      await vi.advanceTimersByTimeAsync(150)

      // Quick action is rejected with 'interrupted'.
      const quickRes = await events.onSkydiveToolCall?.({
        callId: 'tc-epoch-quick',
        name: ALIYUN_DESKTOP_ACTION_TOOL,
        args: '{"action":"open","name":"微信"}',
        speechItemId: 'u-epoch-1',
      })
      expect(JSON.parse(quickRes?.output ?? '{}')).toMatchObject({ status: 'rejected', reason: 'interrupted' })
      expect(dispatchSkydiveReflexKey).not.toHaveBeenCalled()

      // Even if a delegation is attempted on the same utterance, it is rejected with 'interrupted'.
      const delRes = await events.onSkydiveToolCall?.({
        callId: 'tc-epoch-del',
        name: ALIYUN_TOOL_NAME,
        args: '{"text":"打开微信"}',
        speechItemId: 'u-epoch-1',
      })
      expect(JSON.parse(delRes?.output ?? '{}')).toMatchObject({ status: 'rejected', reason: 'interrupted' })
      expect(built.followup).not.toHaveBeenCalled()

      // Fresh speech starting at epoch 6 stamps controlEpoch: 6 onto delegated message source.
      events.onEvent({ type: 'user.speech.started', itemId: 'u-epoch-2' })
      events.onSpeechStopped?.('u-epoch-2')
      events.onFinalTranscript?.('u-epoch-2', '打开微信并帮我查看消息')
      await vi.advanceTimersByTimeAsync(150)
      const okDel = await events.onSkydiveToolCall?.({
        callId: 'tc-epoch-del-2',
        name: ALIYUN_TOOL_NAME,
        args: '{"text":"打开微信"}',
        speechItemId: 'u-epoch-2',
      })
      expect(okDel).toMatchObject({ output: '{"status":"accepted"}', continue: false })
      await vi.waitFor(() => { expect(built.followup).toHaveBeenCalledTimes(1) })
      const source = (built.followup.mock.calls[0]?.[0] as { source?: { controlEpoch?: number } }).source
      expect(source?.controlEpoch).toBe(6)
    } finally {
      await call.close()
      await hostCtx.fiber.dispose()
    }
  })

  it('prevents substring target collisions in isNegatedForSkydiveReflex', () => {
    expect(isNegatedForSkydiveReflex('不要打开微信，打开 QQ 音乐', { kind: 'open', name: 'QQ', label: 'QQ' })).toBe(true)
    expect(isNegatedForSkydiveReflex('不要打开微信，打开 QQ 音乐', { kind: 'open', name: 'QQ 音乐', label: 'QQ 音乐' })).toBe(false)
    expect(isNegatedForSkydiveReflex('不要打开 QQ 音乐，打开 QQ', { kind: 'open', name: 'QQ', label: 'QQ' })).toBe(false)
    expect(isNegatedForSkydiveReflex('不要打开 QQ 音乐，打开 QQ', { kind: 'open', name: 'QQ 音乐', label: 'QQ 音乐' })).toBe(true)
    expect(isNegatedForSkydiveReflex("don't open Chrome, open Chrome Canary", { kind: 'open', name: 'Chrome', label: 'Chrome' })).toBe(true)
    expect(isNegatedForSkydiveReflex("don't open Chrome, open Chrome Canary", { kind: 'open', name: 'Chrome Canary', label: 'Chrome Canary' })).toBe(false)
    expect(isNegatedForSkydiveReflex('不要打开微信和 QQ，打开 QQ', { kind: 'open', name: 'QQ', label: 'QQ' })).toBe(true)
    expect(isNegatedForSkydiveReflex('不要打开微信了，打开微信', { kind: 'open', name: '微信', label: '微信' })).toBe(true)
    expect(isNegatedForSkydiveReflex("don't open WeChat or QQ, open QQ", { kind: 'open', name: 'QQ', label: 'QQ' })).toBe(true)
    expect(isNegatedForSkydiveReflex('不要打开微信或者QQ，打开QQ', { kind: 'open', name: 'QQ', label: 'QQ' })).toBe(true)
    expect(isNegatedForSkydiveReflex('不要打开微信/QQ，打开QQ', { kind: 'open', name: 'QQ', label: 'QQ' })).toBe(true)
    expect(isNegatedForSkydiveReflex('不要打开微信和不要打开QQ，打开QQ', { kind: 'open', name: 'QQ', label: 'QQ' })).toBe(true)
    expect(isNegatedForSkydiveReflex('不要打开微信和别打开QQ，打开QQ', { kind: 'open', name: 'QQ', label: 'QQ' })).toBe(true)
    expect(isNegatedForSkydiveReflex("don't open WeChat and don't open QQ, open QQ", { kind: 'open', name: 'QQ', label: 'QQ' })).toBe(true)
  })

  it('requires explicit spoken hangup intent before voice_end_call hangs up in Skydive', async () => {
    expect(isExplicitVoiceHangupIntent('帮我看看屏幕上写了什么')).toBe(false)
    expect(isExplicitVoiceHangupIntent('别挂电话')).toBe(false)
    expect(isExplicitVoiceHangupIntent('哎呀网页挂了，帮我刷新一下')).toBe(false)
    expect(isExplicitVoiceHangupIntent('别先挂')).toBe(false)
    expect(isExplicitVoiceHangupIntent('这个先挂在后台')).toBe(false)
    expect(isExplicitVoiceHangupIntent('好了，挂断电话吧')).toBe(true)
    expect(isExplicitVoiceHangupIntent('拜拜，结束通话')).toBe(true)
    expect(isExplicitVoiceHangupIntent('好了，先挂吧')).toBe(true)
    expect(isExplicitVoiceHangupIntent('先挂')).toBe(true)
    expect(isExplicitVoiceHangupIntent('挂了吧')).toBe(true)
    expect(isExplicitVoiceHangupIntent('hang up')).toBe(true)
    expect(isExplicitVoiceHangupIntent('end the call')).toBe(true)
    expect(isExplicitVoiceHangupIntent('bye')).toBe(true)

    const hostCtx = new Context()
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: true, verified: true }))
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey } as never)

    const lifecycle = new UtteranceLifecycleMachine()
    lifecycle.recordSpeechOrder('u-hang-1')
    lifecycle.markVerifiedSpeech('u-hang-1')
    const requestEndCall = vi.fn()
    const brain = new SkydiveOmniBrain({
      sessionId: 'sess-hang',
      hostCtx,
      lifecycle,
      isTerminated: () => false,
      isInputInactive: () => false,
      isHangupPending: () => false,
      bumpSeq: () => 1,
      dispatchOmniTask: vi.fn(),
      requestEndCall,
    })

    const sent: Array<Record<string, unknown>> = []
    const tracker = new AliyunToolCallTracker()
    const requestResponseCreate = vi.fn()
    const makeHost = (itemId: string) => ({
      skydive: true,
      warnLabel: 'test-hang',
      speechSeq: 1,
      currentVisibleResponseId: () => `resp-${itemId}`,
      isCancelledPayload: () => false,
      resolveSpeechItemId: () => itemId,
      send: (payload: Record<string, unknown>) => { sent.push(payload) },
      requestResponseCreate,
      events: {
        onEvent: vi.fn(),
        onClose: vi.fn(),
        onEndCallRequested: requestEndCall,
        onSkydiveToolCall: (call: Parameters<SkydiveOmniBrain['handleToolCall']>[0]) => brain.handleToolCall(call),
      },
    })

    // Hallucinated hangup on a screen question is rejected without poisoning the utterance lane.
    brain.onVerifiedFinal('u-hang-1', '帮我看看屏幕上写了什么', makeUtterance('帮我看看屏幕上写了什么'))
    tracker.handleFunctionCall({
      call_id: 'call-hang-bad-1',
      name: ALIYUN_VOICE_END_CALL_TOOL,
      arguments: '{"reason":"done"}',
      response_id: 'resp-u-hang-1',
    }, makeHost('u-hang-1'))
    await vi.waitFor(() => { expect(sent.some(p => p.type === 'conversation.item.create')).toBe(true) })
    const badOutput = (sent[0] as { item?: { output?: string } }).item?.output ?? '{}'
    expect(JSON.parse(badOutput)).toMatchObject({ status: 'rejected', reason: 'no_hangup_intent' })
    expect(requestResponseCreate).toHaveBeenCalledTimes(1)
    expect(requestEndCall).not.toHaveBeenCalled()
    expect(lifecycle.getClaimLane('u-hang-1')).toBeUndefined()

    // Hallucinated desktop_quick_action on the same read-only visual query MUST be rejected with read_only_query.
    const readOnlyRes = await brain.handleToolCall({
      callId: 'call-quick-after-hang-reject',
      name: ALIYUN_DESKTOP_ACTION_TOOL,
      args: '{"action":"open","name":"记事本"}',
      speechItemId: 'u-hang-1',
    })
    expect(readOnlyRes.continue).toBe(true)
    expect(JSON.parse(readOnlyRes.output)).toMatchObject({ status: 'rejected', reason: 'read_only_query' })
    expect(dispatchSkydiveReflexKey).not.toHaveBeenCalled()

    // Rejected hangup on an explicit action utterance still leaves the lane open for the real desktop action.
    lifecycle.recordSpeechOrder('u-hang-action')
    lifecycle.markVerifiedSpeech('u-hang-action')
    brain.onVerifiedFinal('u-hang-action', '打开记事本', makeUtterance('打开记事本'))
    const badHangAction = await brain.handleToolCall({
      callId: 'call-hang-bad-action',
      name: ALIYUN_VOICE_END_CALL_TOOL,
      args: '{}',
      speechItemId: 'u-hang-action',
    })
    expect(JSON.parse(badHangAction.output)).toMatchObject({ status: 'rejected', reason: 'no_hangup_intent' })
    expect(lifecycle.getClaimLane('u-hang-action')).toBeUndefined()
    const quickRes = await brain.handleToolCall({
      callId: 'call-quick-after-action-hang-reject',
      name: ALIYUN_DESKTOP_ACTION_TOOL,
      args: '{"action":"open","name":"记事本"}',
      speechItemId: 'u-hang-action',
    })
    expect(JSON.parse(quickRes.output)).toMatchObject({ status: 'verified' })
    expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1)

    // Negated hangup ("别挂电话") is rejected.
    lifecycle.recordSpeechOrder('u-hang-2')
    lifecycle.markVerifiedSpeech('u-hang-2')
    brain.onVerifiedFinal('u-hang-2', '别挂电话', makeUtterance('别挂电话'))
    const negRes = await brain.handleToolCall({
      callId: 'call-hang-bad-2',
      name: ALIYUN_VOICE_END_CALL_TOOL,
      args: '{}',
      speechItemId: 'u-hang-2',
    })
    expect(negRes.continue).toBe(true)
    expect(JSON.parse(negRes.output)).toMatchObject({ status: 'rejected', reason: 'no_hangup_intent' })
    expect(requestEndCall).not.toHaveBeenCalled()

    // Explicit hangup ("好了，挂断电话吧") succeeds and calls requestEndCall.
    lifecycle.recordSpeechOrder('u-hang-3')
    lifecycle.markVerifiedSpeech('u-hang-3')
    brain.onVerifiedFinal('u-hang-3', '好了，挂断电话吧', makeUtterance('好了，挂断电话吧'))
    const okRes = await brain.handleToolCall({
      callId: 'call-hang-ok',
      name: ALIYUN_VOICE_END_CALL_TOOL,
      args: '{"reason":"user_done"}',
      speechItemId: 'u-hang-3',
    })
    expect(okRes).toEqual({ output: '{"status":"hanging_up"}', continue: false })
    expect(requestEndCall).toHaveBeenCalledWith('call-hang-ok', 'user_done')
    await hostCtx.fiber.dispose()
  })

  it('enforces UtteranceAuthorization fail-closed read-only visual query gate while preserving explicit, compound, and mixed actions', async () => {
    const openNotepad = { kind: 'open', name: '记事本', label: '记事本' } as const
    const openQQ = { kind: 'open', name: 'QQ', label: 'QQ' } as const
    const clickSettings = { kind: 'click', name: '设置', label: '设置' } as const
    const scrollDown = { kind: 'scroll', deltaY: -4, label: '向下滚动' } as const
    const keyUp = { kind: 'key', key: 'ArrowUp', label: '上' } as const

    for (const readOnly of [
      '帮我看看屏幕上写了什么',
      '屏幕上有什么',
      '屏幕上面写了啥',
      '下面是什么内容',
      '左边那个图标是什么',
      'what is on my screen',
      'what is on my screen?',
      'tell me what is on my screen',
      'read the screen',
      '这是什么意思',
      '这个报错是什么意思',
      '念一下上面的内容',
      '读一下屏幕上的字',
      '记事本里写了什么',
      '记事本打开了吗',
      '微信开着吗',
      '现在几点了',
      '这个节点是什么意思',
      '要不要打开记事本？',
      '可以打开记事本吗？',
      '如果打开记事本会怎样',
      '打开记事本？',
      'is notepad open?',
      'what window is open?',
      'should I click settings?',
      '上一页写了什么',
    ]) {
      expect(authorizeSkydiveQuickAction(readOnly, openNotepad), `read-only open: ${readOnly}`)
        .toEqual({ allowed: false, reason: 'read_only_query' })
      expect(authorizeSkydiveQuickAction(readOnly, clickSettings), `read-only click: ${readOnly}`)
        .toEqual({ allowed: false, reason: 'read_only_query' })
      expect(authorizeSkydiveQuickAction(readOnly, scrollDown), `read-only scroll: ${readOnly}`)
        .toEqual({ allowed: false, reason: 'read_only_query' })
      expect(authorizeSkydiveQuickAction(readOnly, keyUp), `read-only key: ${readOnly}`)
        .toEqual({ allowed: false, reason: 'read_only_query' })
    }

    for (const [phrase, reflex] of [
      ['打开记事本', openNotepad],
      ['帮我打开记事本看看里面的内容', openNotepad],
      ['打开记事本看看里面写了什么？', openNotepad],
      ['打开记事本，看看里面写了什么？', openNotepad],
      ['open notepad and see what is inside', openNotepad],
      ['can you open notepad', openNotepad],
      ['别打开微信，打开 QQ', openQQ],
      ['点击设置', clickSettings],
      ['点一下设置看看里面有什么？', clickSettings],
      ['click settings', clickSettings],
      ['往下滚', scrollDown],
      ['往下滚看看下面写了什么', scrollDown],
      ['scroll down', scrollDown],
      ['上', keyUp],
      ['往上', keyUp],
      ['上上左', keyUp],
      ['按一下 esc', { kind: 'key', key: 'Escape', label: 'Esc' } as const],
      ['翻到上一页看看写了什么', { kind: 'key', key: 'PageUp', label: '上一页' } as const],
      ['下一页', { kind: 'key', key: 'PageDown', label: '下一页' } as const],
      ['算了，还是打开记事本吧', openNotepad],
    ] as const) {
      expect(authorizeSkydiveQuickAction(phrase, reflex), `allowed: ${phrase}`).toEqual({ allowed: true })
    }

    // Explicit negation still reports user_negated_action (not read_only_query).
    expect(authorizeSkydiveQuickAction('不要翻页，只告诉我屏幕上写了什么', { kind: 'key', key: 'PageDown', label: '下一页' }))
      .toEqual({ allowed: false, reason: 'user_negated_action' })
    expect(authorizeSkydiveQuickAction('别打开微信，打开 QQ', { kind: 'open', name: '微信', label: '微信' }))
      .toEqual({ allowed: false, reason: 'user_negated_action' })

    // Verify SkydiveOmniBrain rejects read-only query with continue:true and zero OS dispatch, while admitting mixed action+question.
    const hostCtx = new Context()
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: true, verified: true }))
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey } as never)
    const lifecycle = new UtteranceLifecycleMachine()
    const brain = new SkydiveOmniBrain({
      sessionId: 's-ro', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => 1, dispatchOmniTask: vi.fn(),
    })

    lifecycle.recordSpeechOrder('u-ro-1')
    lifecycle.markVerifiedSpeech('u-ro-1')
    brain.onVerifiedFinal('u-ro-1', 'what is on my screen', makeUtterance('what is on my screen'))
    const roOut = await brain.handleToolCall({
      callId: 'c-ro-1', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"open","name":"notepad"}', speechItemId: 'u-ro-1',
    })
    expect(roOut.continue).toBe(true)
    expect(JSON.parse(roOut.output)).toMatchObject({ status: 'rejected', reason: 'read_only_query' })
    expect(dispatchSkydiveReflexKey).not.toHaveBeenCalled()

    lifecycle.recordSpeechOrder('u-mix-1')
    lifecycle.markVerifiedSpeech('u-mix-1')
    brain.onVerifiedFinal('u-mix-1', '打开记事本看看里面的内容', makeUtterance('打开记事本看看里面的内容'))
    const mixOut = await brain.handleToolCall({
      callId: 'c-mix-1', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"open","name":"记事本"}', speechItemId: 'u-mix-1',
    })
    expect(JSON.parse(mixOut.output)).toMatchObject({ status: 'verified' })
    expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1)
    await hostCtx.fiber.dispose()
  })

  it('fixes voice_end_call bidirectionally: admits standalone farewells even after controlEpoch revoke and rejects message-body farewells', async () => {
    // Message-body and quoted commands containing farewell words MUST NEVER hang up.
    for (const embedded of [
      '帮我在 QQ 里给小王发一句再见',
      '给老板发拜拜',
      'send bye to Alex',
      '输入再见',
      '帮我给小王发一句，再见',
      '回复一句拜拜',
      'type goodbye',
      'say bye to Mom',
      '把“再见”发给张三',
      '跟小王说再见',
      '点击挂断按钮',
      '先挂？',
    ]) {
      expect(isExplicitVoiceHangupIntent(embedded), `must reject embedded: ${embedded}`).toBe(false)
    }

    // Standalone/utterance-level farewells & hangup commands MUST pass.
    for (const direct of [
      '再见', '拜拜', '先挂了', 'bye', 'goodbye', 'see you', 'see you later',
      '好了，拜拜', '谢谢，再见', '我先挂了，谢谢', '帮我挂断电话', 'ok thanks bye',
    ]) {
      expect(isExplicitVoiceHangupIntent(direct), `must accept direct: ${direct}`).toBe(true)
    }

    // End-to-end LiveCallRegistry Skydive flow: standalone "再见"/"拜拜"/"bye" reaches omniBrain (not swallowed as greeting)
    // AND succeeds even after controlEpoch advances (hard-revoke does not block hanging up).
    for (const [idx, farewell] of ['再见', '拜拜', 'bye', 'see you', '先挂了'].entries()) {
      const hostCtx = new Context()
      let epoch = 1
      hostCtx.provide('avenloDesktopPulse', {
        currentSkydiveControlEpoch: () => epoch,
        prewarmSkydivePerception: vi.fn(),
        releaseSkydiveLease: vi.fn(),
      } as never)
      let events!: VoiceProviderEvents
      const onRequestHangup = vi.fn(async () => {})
      const provider: VoiceProvider = {
        kind: 'aliyun',
        status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
        start: async (_input, ev) => {
          events = ev
          return {
            kind: 'aliyun', callId: `call-fw-${String(idx)}`, transport: 'aliyun-websocket',
            connect: async () => {}, send: async () => {}, sendAudio: async () => {},
            cancelSpeech: async () => {}, close: async () => {},
          }
        },
      }
      const built = createTestAgent(`sess-fw-${String(idx)}`)
      const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, ctx: hostCtx, turnSettleMs: 0 })
      const call = await registry.start({ sessionId: `sess-fw-${String(idx)}`, skydive: true })
      try {
        events.onEvent({ type: 'session.started', session: { id: `s-fw-${String(idx)}` } })
        events.onEvent({ type: 'user.speech.started', itemId: `u-fw-${String(idx)}` })
        // Hard revoke bumps controlEpoch BEFORE final transcript & voice_end_call arrive.
        epoch = 2
        events.onSpeechStopped?.(`u-fw-${String(idx)}`)
        events.onFinalTranscript?.(`u-fw-${String(idx)}`, farewell)
        const res = await events.onSkydiveToolCall?.({
          callId: `tc-fw-${String(idx)}`,
          name: ALIYUN_VOICE_END_CALL_TOOL,
          args: '{"reason":"farewell"}',
          speechItemId: `u-fw-${String(idx)}`,
        })
        expect(res, farewell).toEqual({ output: '{"status":"hanging_up"}', continue: false })
        void onRequestHangup
      } finally {
        await call.close()
        await hostCtx.fiber.dispose()
      }
    }
  })

  it('closes edge-case cracks: no cross-turn onset fallback, fail-closed missing controlEpoch after revoke, C++/C# preservation, and destructive parity', async () => {
    // 1. VoiceTraceTracker never falls back from an unknown itemId to an unrelated turn's onset.
    const tracker = new VoiceTraceTracker({ callId: 'c-onset', t0: 0, mode: () => 'omni' })
    tracker.recordSpeechOnset('turn-1', 1_000, 3)
    expect(tracker.resolveSpeechOnset(['turn-1'])).toEqual({ startedAt: 1_000, controlEpoch: 3 })
    expect(tracker.resolveSpeechOnset(['turn-2-unknown'])).toBeUndefined()
    // Anonymous onset works only when caller passes no explicit itemId.
    tracker.recordSpeechOnset(undefined, 2_000, 4)
    expect(tracker.resolveSpeechOnset([undefined])).toEqual({ startedAt: 2_000, controlEpoch: 4 })
    expect(tracker.resolveSpeechOnset(['turn-3-unknown'])).toBeUndefined()

    // 2. isControlEpochStale fails closed when an active hard-revoke exists (epoch > 0) and utterance.trace.controlEpoch is missing.
    const hostCtx = new Context()
    let epoch = 2
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: true, verified: true }))
    hostCtx.provide('avenloDesktopPulse', {
      currentSkydiveControlEpoch: () => epoch,
      dispatchSkydiveReflexKey,
    } as never)
    const lifecycle = new UtteranceLifecycleMachine()
    const dispatchOmniTask = vi.fn()
    const requestEndCall = vi.fn()
    const brain = new SkydiveOmniBrain({
      sessionId: 's-missing-epoch', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => 1, dispatchOmniTask, requestEndCall,
    })
    lifecycle.recordSpeechOrder('u-no-epoch')
    lifecycle.markVerifiedSpeech('u-no-epoch')
    brain.onVerifiedFinal('u-no-epoch', '打开记事本', makeUtterance('打开记事本'))
    const staleQuick = await brain.handleToolCall({
      callId: 'c-no-epoch-q', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"open","name":"记事本"}', speechItemId: 'u-no-epoch',
    })
    expect(JSON.parse(staleQuick.output)).toMatchObject({ status: 'rejected', reason: 'interrupted' })
    expect(dispatchSkydiveReflexKey).not.toHaveBeenCalled()

    // When zero hard-revokes have occurred (epoch === 0), missing controlEpoch still allows execution.
    epoch = 0
    const freshQuick = await brain.handleToolCall({
      callId: 'c-epoch-zero', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"open","name":"记事本"}', speechItemId: 'u-no-epoch',
    })
    expect(JSON.parse(freshQuick.output)).toMatchObject({ status: 'verified' })
    expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1)

    // Even when epoch > 0 and controlEpoch is missing, voice_end_call is exempt and succeeds.
    epoch = 3
    lifecycle.recordSpeechOrder('u-end-missing-epoch')
    lifecycle.markVerifiedSpeech('u-end-missing-epoch')
    brain.onVerifiedFinal('u-end-missing-epoch', '再见', makeUtterance('再见'))
    const endRes = await brain.handleToolCall({
      callId: 'c-end-missing-epoch', name: ALIYUN_VOICE_END_CALL_TOOL, args: '{}', speechItemId: 'u-end-missing-epoch',
    })
    expect(endRes).toEqual({ output: '{"status":"hanging_up"}', continue: false })
    expect(requestEndCall).toHaveBeenCalledTimes(1)
    await hostCtx.fiber.dispose()

    // 3. normalizeClauseTarget preserves +/# so C++ / C# / C never collide in compound negation.
    expect(isNegatedForSkydiveReflex('不要打开 C，打开 C++', { kind: 'open', name: 'C++', label: 'C++' })).toBe(false)
    expect(isNegatedForSkydiveReflex('不要打开 C，打开 C++', { kind: 'open', name: 'C', label: 'C' })).toBe(true)
    expect(isNegatedForSkydiveReflex('不要打开 C++，打开 C#', { kind: 'open', name: 'C#', label: 'C#' })).toBe(false)
    expect(isNegatedForSkydiveReflex('不要打开 C++，打开 C#', { kind: 'open', name: 'C++', label: 'C++' })).toBe(true)

    // 4. Exported voice isDestructiveQuickTarget aligns with observation keywords (including destroy/close/quit/exit).
    for (const danger of ['发送', '发+送', '关闭', '退出', 'Delete', 'Destroy', 'Close', 'Quit', 'Exit', 'Checkout']) {
      expect(isDestructiveQuickTarget(danger), danger).toBe(true)
    }
    for (const safe of ['记事本', '设置', '搜索', '取消', 'C++', 'C#', 'Cancel']) {
      expect(isDestructiveQuickTarget(safe), safe).toBe(false)
    }
  })

  it('blocks Chinese read-screen/attributive/interrogative/scrollbar queries while preserving imperative actions and unpunctuated farewells', async () => {
    const openNotepad = { kind: 'open', name: '记事本', label: '记事本' } as const
    const openSettings = { kind: 'open', name: '设置', label: '设置' } as const
    const clickSettings = { kind: 'click', name: '设置', label: '设置' } as const
    const openQQMusic = { kind: 'open', name: 'QQ 音乐', label: 'QQ 音乐' } as const
    const scrollDown = { kind: 'scroll', deltaY: -4, label: '向下滚动' } as const
    const keyDown = { kind: 'key', key: 'PageDown', label: '下一页' } as const

    // 1. All 8 Chinese pure read-screen / attributive / interrogative / choice / scrollbar queries MUST fail closed.
    const readOnlyQueries = [
      '帮我读一下打开的文档里写了什么',
      '告诉我怎么打开设置',
      '帮我看看刚刚打开的微信里说了啥',
      '帮我看看这个网页怎么往下滑',
      '把那个点开的菜单念出来',
      '这上面写的是打开还是关闭',
      '帮我读一下刚打开的记事本',
      '看看屏幕上的滚动条在哪',
      '看看屏幕上的滚动条',
      '屏幕上是不是打开了记事本',
    ]
    for (const query of readOnlyQueries) {
      for (const reflex of [openNotepad, openSettings, clickSettings, scrollDown, keyDown]) {
        expect(authorizeSkydiveQuickAction(query, reflex), `must block ${query} for ${reflex.kind}`).toEqual({
          allowed: false,
          reason: 'read_only_query',
        })
      }
    }

    // Verify end-to-end through SkydiveOmniBrain.handleToolCall: zero OS calls for read-screen queries.
    const hostCtx = new Context()
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: true, verified: true }))
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey } as never)
    const lifecycle = new UtteranceLifecycleMachine()
    let seq = 0
    const brain = new SkydiveOmniBrain({
      sessionId: 's-ro-zh', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => ++seq, dispatchOmniTask: vi.fn(),
    })
    for (const [idx, [query, args]] of ([
      ['帮我读一下打开的文档里写了什么', '{"action":"open","name":"文档"}'],
      ['告诉我怎么打开设置', '{"action":"open","name":"设置"}'],
      ['帮我看看这个网页怎么往下滑', '{"action":"scroll","direction":"down"}'],
      ['把那个点开的菜单念出来', '{"action":"click","name":"设置"}'],
      ['看看屏幕上的滚动条在哪', '{"action":"scroll","direction":"down"}'],
    ] as const).entries()) {
      const id = `u-ro-zh-${String(idx)}`
      lifecycle.recordSpeechOrder(id)
      lifecycle.markVerifiedSpeech(id)
      brain.onVerifiedFinal(id, query, makeUtterance(query))
      const res = await brain.handleToolCall({
        callId: `c-ro-zh-${String(idx)}`, name: ALIYUN_DESKTOP_ACTION_TOOL, args, speechItemId: id,
      })
      expect(res.continue, query).toBe(true)
      expect(JSON.parse(res.output), query).toMatchObject({ status: 'rejected', reason: 'read_only_query' })
    }
    expect(dispatchSkydiveReflexKey).not.toHaveBeenCalled()

    // 2. Normal imperative commands 100% stay authorized.
    for (const [cmd, reflex] of [
      ['打开记事本', openNotepad],
      ['往下滑一点', scrollDown],
      ['帮我点设置', clickSettings],
      ['不要打开微信，打开 QQ 音乐', openQQMusic],
      ['向上滑', { kind: 'scroll', deltaY: 4, label: '向上滚动' } as const],
      ['往下滚', scrollDown],
      ['向下滚', scrollDown],
      ['向上滚', { kind: 'scroll', deltaY: 4, label: '向上滚动' } as const],
      ['滑到底', scrollDown],
      ['滚到底', scrollDown],
      ['翻页', keyDown],
      ['下拉', scrollDown],
      ['上滑', { kind: 'scroll', deltaY: 4, label: '向上滚动' } as const],
      ['算了，还是打开记事本吧', openNotepad],
    ] as const) {
      expect(authorizeSkydiveQuickAction(cmd, reflex), `must allow: ${cmd}`).toEqual({ allowed: true })
    }

    // 3. Issue 6: Unpunctuated compound Chinese farewells pass while quoted/message-body farewells stay strictly blocked.
    for (const farewell of ['拜拜啦晚安', '再见晚安', '拜拜啦谢谢', '先挂了辛苦了', '挂了吧早点休息', '拜拜，早点休息']) {
      expect(isExplicitVoiceHangupIntent(farewell), `must accept farewell: ${farewell}`).toBe(true)
    }
    for (const nonHangup of ['给小王发再见', '把屏幕上的再见两个字念出来']) {
      expect(isExplicitVoiceHangupIntent(nonHangup), `must reject non-hangup: ${nonHangup}`).toBe(false)
    }
    await hostCtx.fiber.dispose()
  })

  it('rejects stale s1 voice_end_call in Skydive once user starts speaking s2 (even before s2 finalizes) without breaking clean hangup', async () => {
    // 1. Direct SkydiveOmniBrain test: s1 ("再见") verified, then s2 starts speaking (unresolved) -> s1 voice_end_call rejected!
    const hostCtx = new Context()
    const lifecycle = new UtteranceLifecycleMachine()
    const requestEndCall = vi.fn()
    const brain = new SkydiveOmniBrain({
      sessionId: 's-barge-hang', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => 1, dispatchOmniTask: vi.fn(), requestEndCall,
    })
    lifecycle.recordSpeechOrder('s1')
    lifecycle.markVerifiedSpeech('s1')
    brain.onVerifiedFinal('s1', '再见', makeUtterance('再见'))
    // User immediately starts speaking s2 ("算了别挂"), not yet finalized.
    lifecycle.recordSpeechOrder('s2')

    expect(brain.hasVerifiedHangupIntent('s1')).toBe(false)
    const blocked = await brain.handleToolCall({
      callId: 'c-stale-hang', name: ALIYUN_VOICE_END_CALL_TOOL, args: '{"reason":"farewell"}', speechItemId: 's1',
    })
    expect(blocked).toEqual({ output: '{"status":"rejected","reason":"superseded"}', continue: false })
    expect(requestEndCall).not.toHaveBeenCalled()

    // 2. Full LiveCallRegistry Skydive flow: s1 ("再见") + unfinalized s2 barge-in keeps the call alive; standalone s3 ("再见") hangs up.
    let events!: VoiceProviderEvents
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, ev) => {
        events = ev
        return {
          kind: 'aliyun', callId: 'c-skydive-barge-hang', transport: 'aliyun-websocket',
          connect: async () => {}, send: async () => {}, sendAudio: async () => {},
          cancelSpeech: async () => {}, close: async () => {},
        }
      },
    }
    const built = createTestAgent('sess-skydive-barge-hang')
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, ctx: hostCtx, turnSettleMs: 0 })
    const call = await registry.start({ sessionId: 'sess-skydive-barge-hang', skydive: true })
    let closed = false
    const off = call.subscribe((ev) => { if (ev.type === 'closed') closed = true })
    try {
      events.onEvent({ type: 'session.started', session: { id: 'rt-barge-hang' } })
      events.onEvent({ type: 'user.speech.started', itemId: 's1' })
      events.onSpeechStopped?.('s1')
      events.onFinalTranscript?.('s1', '再见')
      // User starts s2 before s1's voice_end_call arrives (s2 not finalized yet).
      events.onEvent({ type: 'user.speech.started', itemId: 's2' })
      const bargeRes = await events.onSkydiveToolCall?.({
        callId: 'tc-s1-hang', name: ALIYUN_VOICE_END_CALL_TOOL, args: '{"reason":"farewell"}', speechItemId: 's1',
      })
      expect(bargeRes).toEqual({ output: '{"status":"rejected","reason":"superseded"}', continue: false })
      events.onFinalTranscript?.('s2', '算了别挂')
      expect(closed).toBe(false)

      // Standalone "再见" with no subsequent speech still hangs up cleanly.
      events.onEvent({ type: 'user.speech.started', itemId: 's3' })
      events.onSpeechStopped?.('s3')
      events.onFinalTranscript?.('s3', '再见')
      const cleanRes = await events.onSkydiveToolCall?.({
        callId: 'tc-s3-hang', name: ALIYUN_VOICE_END_CALL_TOOL, args: '{"reason":"farewell"}', speechItemId: 's3',
      })
      expect(cleanRes).toEqual({ output: '{"status":"hanging_up"}', continue: false })
    } finally {
      off()
      await call.close()
      await hostCtx.fiber.dispose()
    }
  })

  it('rejects reported speech and quoted screen descriptions while preserving direct quoted click targets and noise/greeting-resilient hangup', async () => {
    const openNotepad = { kind: 'open', name: '记事本', label: '记事本' } as const
    const clickConfirm = { kind: 'click', name: '确定', label: '确定' } as const
    for (const [text, reflex] of [
      ['他说打开设置', openNotepad],
      ['页面上写着“点击确定”', clickConfirm],
      ['“打开记事本”', openNotepad],
      ['The button says open Notepad', openNotepad],
      ['He told me to click Save', clickConfirm],
    ] as const) {
      expect(authorizeSkydiveQuickAction(text, reflex), text).toEqual({ allowed: false, reason: 'read_only_query' })
    }
    expect(authorizeSkydiveQuickAction('帮我点击“确定”', clickConfirm)).toEqual({ allowed: true })
    expect(authorizeSkydiveQuickAction("click 'Save'", clickConfirm)).toEqual({ allowed: true })

    // Noise dropped or non-command greeting must NOT permanently suppress valid hangup; verified command MUST suppress it.
    const lifecycle = new UtteranceLifecycleMachine()
    let endCalls = 0
    const brain = new SkydiveOmniBrain({
      sessionId: 'sess-hang-noise-vs-cmd',
      skydive: true,
      hostCtx: undefined,
      lifecycle,
      isTerminated: () => false,
      isInputInactive: () => false,
      isHangupPending: () => false,
      bumpSeq: () => 1,
      dispatchOmniTask: () => {},
      requestEndCall: () => { endCalls += 1 },
    })
    lifecycle.recordSpeechOrder('u1')
    lifecycle.markVerifiedSpeech('u1', true)
    brain.onVerifiedFinal('u1', '再见', {
      id: 1, startedAt: 1, dispatched: false, hasAsrFinal: true, hasToolDelegation: false,
      trace: { traceId: 't1', turn: 1, createdAt: 1, startedAt: 1 },
    })

    // In-flight u2 (unresolved) blocks hangup
    lifecycle.recordSpeechOrder('u2')
    expect(await brain.handleToolCall({ callId: 'c1', name: ALIYUN_VOICE_END_CALL_TOOL, args: '{}', speechItemId: 'u1' }))
      .toEqual({ output: '{"status":"rejected","reason":"superseded"}', continue: false })

    // Once u2 is dropped as noise, u1 hangup is allowed again
    lifecycle.dropUnresolvedSpeech('u2')
    expect(brain.hasVerifiedHangupIntent('u1')).toBe(true)

    // Non-command greeting u3 (supersedesCommand=false) does NOT permanently block u1
    lifecycle.recordSpeechOrder('u3')
    lifecycle.markVerifiedSpeech('u3', false)
    expect(brain.hasVerifiedHangupIntent('u1')).toBe(true)
    expect(await brain.handleToolCall({ callId: 'c2', name: ALIYUN_VOICE_END_CALL_TOOL, args: '{}', speechItemId: 'u1' }))
      .toEqual({ output: '{"status":"hanging_up"}', continue: false })
    expect(endCalls).toBe(1)

    // Verified command u4 (supersedesCommand=true) permanently supersedes u1
    lifecycle.recordSpeechOrder('u4')
    lifecycle.markVerifiedSpeech('u4', true)
    expect(brain.hasVerifiedHangupIntent('u1')).toBe(false)
    expect(await brain.handleToolCall({ callId: 'c3', name: ALIYUN_VOICE_END_CALL_TOOL, args: '{}', speechItemId: 'u1' }))
      .toEqual({ output: '{"status":"rejected","reason":"superseded"}', continue: false })
    expect(endCalls).toBe(1)
  })

  it('rejects duplicate desktop_quick_action callId replay with already_executed while preserving multi-step utterances', async () => {
    const hostCtx = new Context()
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: true }))
    hostCtx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey } as never)
    const lifecycle = new UtteranceLifecycleMachine()
    lifecycle.recordSpeechOrder('u-dup-qa')
    lifecycle.markVerifiedSpeech('u-dup-qa')
    const brain = new SkydiveOmniBrain({
      sessionId: 's-dup-qa', hostCtx, lifecycle,
      isTerminated: () => false, isInputInactive: () => false, isHangupPending: () => false,
      bumpSeq: () => 1, dispatchOmniTask: vi.fn(),
    })
    brain.onVerifiedFinal('u-dup-qa', '往上跳', makeUtterance('往上跳'))

    const first = await brain.handleToolCall({
      callId: 'c-qa-1', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"ArrowUp"}', speechItemId: 'u-dup-qa',
    })
    expect(first).toEqual({ output: '{"status":"input_sent"}', continue: false })
    expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1)

    const replay = await brain.handleToolCall({
      callId: 'c-qa-1', name: ALIYUN_DESKTOP_ACTION_TOOL, args: '{"action":"key","key":"ArrowUp"}', speechItemId: 'u-dup-qa',
    })
    expect(JSON.parse(replay.output)).toMatchObject({ status: 'rejected', reason: 'already_executed' })
    expect(replay.continue).toBe(false)
    expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1)
    await hostCtx.fiber.dispose()
  })
})
