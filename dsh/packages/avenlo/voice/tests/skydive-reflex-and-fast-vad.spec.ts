import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { buildAliyunSessionUpdate } from '../src/aliyun/protocol.js'
import { renderRecentConversationContext } from '../src/companion-context.js'
import { LiveCallRegistry } from '../src/controller.js'
import { renderLiveInstructions, SKYDIVE_LIVE_INSTRUCTIONS } from '../src/prompts.js'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import {
  classifySkydiveVoiceReflex,
  executeSkydiveVoiceReflex,
  isMilestoneOrQuestionSpeech,
  shouldSpeakSkydiveToolReply,
} from '../src/skydive-reflex.js'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.js'
import { createTestAgent } from './test-doubles.js'

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 16; i += 1) await Promise.resolve()
}

describe('Skydive voice reflex short-circuit, 500ms semantic VAD, and terse milestone speech', () => {
  it('uses 500ms semantic VAD silence for Skydive and keeps 1200ms for normal voice calls', () => {
    const skydiveUpdate = buildAliyunSessionUpdate({ instructions: 'test', skydive: true })
    const normalUpdate = buildAliyunSessionUpdate({ instructions: 'test' })
    expect(Reflect.get(Reflect.get(skydiveUpdate, 'session') as object, 'turn_detection')).toMatchObject({
      type: 'semantic_vad_ec',
      threshold: 0.45,
      silence_duration_ms: 500,
    })
    expect(Reflect.get(Reflect.get(normalUpdate, 'session') as object, 'turn_detection')).toMatchObject({
      type: 'semantic_vad_ec',
      silence_duration_ms: 1200,
    })
  })

  it('classifies atomic directional/meta reflexes strictly without false-matching multi-clause utterances', () => {
    expect(classifySkydiveVoiceReflex('上')).toEqual({ kind: 'key', key: 'ArrowUp', label: '上' })
    expect(classifySkydiveVoiceReflex('按上')).toEqual({ kind: 'key', key: 'ArrowUp', label: '上' })
    expect(classifySkydiveVoiceReflex('往左按')).toEqual({ kind: 'key', key: 'ArrowLeft', label: '左' })
    expect(classifySkydiveVoiceReflex('向右按。')).toEqual({ kind: 'key', key: 'ArrowRight', label: '右' })
    expect(classifySkydiveVoiceReflex('别按上')).toBeUndefined()
    for (const question of ['上？', '打开记事本？', '停？', '按上？', 'Escape?']) {
      expect(classifySkydiveVoiceReflex(question), question).toBeUndefined()
    }
    expect(classifySkydiveVoiceReflex('往左！')).toEqual({ kind: 'key', key: 'ArrowLeft', label: '左' })
    expect(classifySkydiveVoiceReflex('down')).toEqual({ kind: 'key', key: 'ArrowDown', label: '下' })
    expect(classifySkydiveVoiceReflex('回车')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('enter')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('空格')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('space')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('撤回')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('撤销')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('undo')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('快点！')).toEqual({ kind: 'play_control', action: 'faster' })
    expect(classifySkydiveVoiceReflex('停')).toEqual({ kind: 'play_control', action: 'pause' })
    expect(classifySkydiveVoiceReflex('停止自动操作。')).toEqual({ kind: 'play_control', action: 'stop' })
    expect(classifySkydiveVoiceReflex('stop')).toEqual({ kind: 'play_control', action: 'stop' })
    expect(classifySkydiveVoiceReflex('继续')).toEqual({ kind: 'play_control', action: 'resume' })
    expect(classifySkydiveVoiceReflex('暂停，先看左侧那一列')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('打开我的浏览器搜索 2048')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('别按esc')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('点击确定')).toEqual({ kind: 'click', name: '确定', label: '确定' })

    expect(isMilestoneOrQuestionSpeech('已合成 512 方块')).toBe(true)
    expect(isMilestoneOrQuestionSpeech('游戏结束了')).toBe(true)
    expect(isMilestoneOrQuestionSpeech('已向左移动一步')).toBe(false)

    // Bare mechanical acks stay silent, while substantive answers/outcomes/milestones speak naturally.
    for (const quiet of ['好了', '好的。', '行。', 'ok', '嗯。']) {
      expect(shouldSpeakSkydiveToolReply(quiet), quiet).toBe(false)
    }
    for (const speak of [
      '应用已关闭。',
      '已找到目标并打开窗口。',
      '页面顶部显示当前状态为已连接。',
      '目标已达成，停止操作。',
      '找不到这个按钮。',
      '要继续吗？',
    ]) {
      expect(shouldSpeakSkydiveToolReply(speak), speak).toBe(true)
    }
  })

  it('dispatches Skydive once per utterance and delegates only when a key was explicitly not sent', async () => {
    const built = createTestAgent('skydive-reflex-session')
    const hostCtx = new Context()
    const dispatchSkydiveReflexKey = vi.fn(
      async (_sid: string, _req: unknown): Promise<{ handled: boolean; reason?: string }> => ({ handled: true }),
    )
    const handleSkydivePlayControl = vi.fn((_sid: string, action: string) => ({
      handled: true,
      phase: action === 'pause' ? 'paused_for_human' : 'running',
      gear: action === 'faster' ? 'turbo' : 'fast',
      spokenAck: action === 'faster' ? '好，切到极速档！' : '已暂停。',
    }))
    const startSkydiveContinuousPlay = vi.fn()
    hostCtx.provide('avenloDesktopPulse', {
      current: () => ({ enabled: false, category: 'other', appName: 'msedge', focusDurationMs: 0, switchCount5m: 0, ideTerminalPingPong5m: 0, sampledAt: Date.now() }),
      subscribe: () => () => {},
      isEnabled: () => false,
      setEnabled: () => ({ enabled: false, category: 'other', appName: 'msedge', focusDurationMs: 0, switchCount5m: 0, ideTerminalPingPong5m: 0, sampledAt: Date.now() }),
      interruptForRedirect: vi.fn(() => true),
      dispatchSkydiveReflexKey,
      handleSkydivePlayControl,
      startSkydiveContinuousPlay,
      isSkydiveTerseSpeechActive: () => true,
    } as never)

    let events!: VoiceProviderEvents
    const sent: unknown[] = []
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, ev) => {
        events = ev
        return {
          kind: 'aliyun',
          callId: 'reflex-call',
          transport: 'aliyun-websocket',
          sessionOwned: false,
          speak: async () => {},
          cancelSpeech: async () => {},
          connect: async () => {},
          send: async (msg) => { sent.push(msg) },
          sendAudio: async () => {},
          close: async () => {},
        }
      },
    }

    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, ctx: hostCtx, turnSettleMs: 300 })
    const call = await registry.start({ sessionId: 'skydive-reflex-session', skydive: true })
    try {
      // 1. Authorized directional reflex bypasses turnSettleMs AND skips cloud LLM completely.
      const propose = (id: string) => {
        events.onEvent({
          type: 'delegation.created',
          item: { type: 'delegation', id, target: 'client', content: [{ type: 'input_text', text: '按一次上方向键' }] },
        })
      }
      events.onEvent({ type: 'user.speech.started', itemId: 'u1' })
      events.onSpeechStopped?.('u1')
      propose('early')
      events.onFinalTranscript?.('u1', '上')
      await flushMicrotasks()
      propose('late')
      events.onFinalTranscript?.('u1', '上')
      await new Promise(resolve => setTimeout(resolve, 90))
      expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1)
      expect(dispatchSkydiveReflexKey).toHaveBeenCalledWith('skydive-reflex-session', expect.objectContaining({ kind: 'key', key: 'ArrowUp', label: '上' }))
      expect(dispatchSkydiveReflexKey.mock.calls[0]?.[1]).toMatchObject({ kind: 'key', key: 'ArrowUp', label: '上' })
      expect(typeof (dispatchSkydiveReflexKey.mock.calls[0]?.[1] as { traceId?: unknown } | undefined)?.traceId).toBe('string')
      expect(built.followup).not.toHaveBeenCalled()

      // 2. Meta play control ("快点") invokes handleSkydivePlayControl and speaks brief ack.
      events.onFinalTranscript?.('u2', '快点')
      await flushMicrotasks()
      expect(handleSkydivePlayControl).toHaveBeenCalledWith('skydive-reflex-session', 'faster')
      expect(built.followup).not.toHaveBeenCalled()
      expect(sent.some(m => JSON.stringify(m).includes('好，切到极速档！'))).toBe(true)

      // 3. Unknown results and blocked windows must never retry through another path.
      dispatchSkydiveReflexKey.mockRejectedValueOnce(new Error('driver disconnected'))
      events.onFinalTranscript?.('uncertain', '左')
      await flushMicrotasks()
      dispatchSkydiveReflexKey.mockResolvedValueOnce({ handled: false, reason: 'blocked_command_surface' })
      events.onFinalTranscript?.('blocked', '下')
      await flushMicrotasks()
      expect(built.followup).not.toHaveBeenCalled()
      expect(sent.some(m => JSON.stringify(m).includes('无法确认操作结果'))).toBe(true)

      // A review request or initial permission gate is an explicit non-dispatch.
      dispatchSkydiveReflexKey.mockResolvedValueOnce({ handled: false, reason: 'no_control_consent' })
      events.onFinalTranscript?.('u3', '左')
      await flushMicrotasks()
      expect(built.followup).toHaveBeenCalledTimes(1)
      dispatchSkydiveReflexKey.mockResolvedValueOnce({ handled: false, reason: 'requires_control_review' })
      events.onFinalTranscript?.('review', '下一页')
      await flushMicrotasks()
      expect(built.followup).toHaveBeenCalledTimes(2)

      // 4. Semantic play request delegates cleanly to Route B agent (no continuous-driver arming).
      events.onFinalTranscript?.('u4', '帮我玩 2048 合成 512')
      await new Promise(resolve => setTimeout(resolve, 120))
      await flushMicrotasks()
      expect(built.followup).toHaveBeenCalledTimes(3)
      expect(startSkydiveContinuousPlay).not.toHaveBeenCalled()
    } finally {
      await call.close()
      await built.ctx.fiber.dispose()
      await hostCtx.fiber.dispose()
    }
  })

  it('excludes internal avenlo-memory user messages from recent voice conversation context', async () => {
    const built = createTestAgent('voice-internal-memory-filter', [
      {
        type: 'user/message',
        seq: SessionSeq(1),
        time: 1,
        surfaceOp: 'append',
        data: {
          id: MessageId('u-real'),
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: '真实用户问题' }],
        },
      },
      {
        type: 'user/message',
        seq: SessionSeq(2),
        time: 2,
        surfaceOp: 'append',
        data: {
          id: MessageId('u-mem'),
          role: 'user',
          source: { kind: 'avenlo-memory' } as never,
          content: [{ type: 'text', text: '<memory_invalidation>内部记忆提示</memory_invalidation>' }],
        },
      },
    ])
    const hostCtx = new Context()
    hostCtx.provide('agents' as never, { roots: () => [built.agent] } as never)
    try {
      const rendered = renderRecentConversationContext(hostCtx, SessionId('voice-internal-memory-filter'))
      expect(rendered).toContain('User: 真实用户问题')
      expect(rendered).not.toContain('内部记忆提示')
    } finally {
      await built.ctx.fiber.dispose()
      await hostCtx.fiber.dispose()
    }
  })

  it('includes SKYDIVE_LIVE_INSTRUCTIONS on initial connect and instruction refresh for Skydive calls, and omits it for non-Skydive calls', async () => {
    for (const skydive of [true, false] as const) {
      const built = createTestAgent(`skydive-instructions-${String(skydive)}`)
      let capturedInitialInstructions = ''
      let providerEvents!: VoiceProviderEvents
      const sent: Array<{ type?: string; session?: { instructions?: string } }> = []
      const provider: VoiceProvider = {
        kind: 'aliyun',
        status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
        start: async (input, ev) => {
          capturedInitialInstructions = input.instructions
          providerEvents = ev
          return {
            kind: 'aliyun',
            callId: `inst-call-${String(skydive)}`,
            transport: 'aliyun-websocket',
            sessionOwned: false,
            speak: async () => {},
            cancelSpeech: async () => {},
            connect: async () => {},
            send: async (msg) => { sent.push(msg) },
            sendAudio: async () => {},
            close: async () => {},
          }
        },
      }
      let memoryTag = '记忆一'
      const instructionsProvider = vi.fn((_sessionId: string, options?: { readonly skydive?: boolean }) =>
        renderLiveInstructions('', {
          memory: `<memory>\n- ${memoryTag}\n</memory>`,
          ...(options?.skydive === true ? { skydive: true } : {}),
        }),
      )
      const registry = new LiveCallRegistry(() => built.agent, {
        aliyun: provider,
        instructions: instructionsProvider,
      })
      const call = await registry.start({
        sessionId: `skydive-instructions-${String(skydive)}`,
        ...(skydive ? { skydive: true as const } : {}),
      })
      try {
        if (skydive) {
          expect(capturedInitialInstructions).toContain(SKYDIVE_LIVE_INSTRUCTIONS)
          expect(instructionsProvider).toHaveBeenCalledWith(`skydive-instructions-${String(skydive)}`, { skydive: true })
        } else {
          expect(capturedInitialInstructions).not.toContain(SKYDIVE_LIVE_INSTRUCTIONS)
          expect(instructionsProvider).toHaveBeenCalledWith(`skydive-instructions-${String(skydive)}`)
        }

        // Trigger mid-call instruction refresh and verify Skydive instructions stay intact (or absent for non-Skydive).
        providerEvents.onEvent({ type: 'session.started', session: { id: `inst-ready-${String(skydive)}` } })
        memoryTag = '记忆二：已更新'
        await registry.refreshMemoryInstructions()

        await vi.waitFor(() => {
          expect(sent).toHaveLength(1)
        })
        expect(sent[0]?.type).toBe('session.update')
        expect(sent[0]?.session?.instructions).toContain('记忆二：已更新')
        if (skydive) {
          expect(sent[0]?.session?.instructions).toContain(SKYDIVE_LIVE_INSTRUCTIONS)
        } else {
          expect(sent[0]?.session?.instructions).not.toContain(SKYDIVE_LIVE_INSTRUCTIONS)
        }
      } finally {
        await call.close()
        await built.ctx.fiber.dispose()
      }
    }

    // Also verify default instructions fallback (when no custom instructions provider is passed).
    const builtDefault = createTestAgent('skydive-default-instructions')
    let defaultInitial = ''
    const defaultProvider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (input) => {
        defaultInitial = input.instructions
        return {
          kind: 'aliyun',
          callId: 'default-inst-call',
          transport: 'aliyun-websocket',
          sessionOwned: false,
          speak: async () => {},
          cancelSpeech: async () => {},
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          close: async () => {},
        }
      },
    }
    const defaultRegistry = new LiveCallRegistry(() => builtDefault.agent, { aliyun: defaultProvider })
    const defaultCall = await defaultRegistry.start({ sessionId: 'skydive-default-instructions', skydive: true })
    try {
      expect(defaultInitial).toContain(SKYDIVE_LIVE_INSTRUCTIONS)
    } finally {
      await defaultCall.close()
      await builtDefault.ctx.fiber.dispose()
    }
  })

  it('caps non-reflex Skydive turnSettleMs to 60ms while keeping non-Skydive calls at full 300ms', async () => {
    vi.useFakeTimers()
    try {
      const makeCall = async (skydive: boolean) => {
        const sid = skydive ? 'skydive-settle-fast' : 'normal-settle-300'
        const built = createTestAgent(sid)
        let ev!: VoiceProviderEvents
        const provider: VoiceProvider = {
          kind: 'aliyun',
          status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
          start: async (_input, providerEvents) => {
            ev = providerEvents
            return {
              kind: 'aliyun',
              callId: `settle-${sid}`,
              transport: 'aliyun-websocket',
              sessionOwned: false,
              speak: async () => {},
              cancelSpeech: async () => {},
              connect: async () => {},
              send: async () => {},
              sendAudio: async () => {},
              close: async () => {},
            }
          },
        }
        const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, turnSettleMs: 300 })
        const call = await registry.start({ sessionId: sid, ...(skydive ? { skydive: true as const } : {}) })
        return { built, call, ev }
      }

      const skydiveFix = await makeCall(true)
      const normalFix = await makeCall(false)
      try {
        skydiveFix.ev.onFinalTranscript?.('s-1', '打开浏览器玩2048')
        normalFix.ev.onFinalTranscript?.('n-1', '打开浏览器玩2048')

        // Before 60ms, neither non-reflex command has flushed yet.
        await vi.advanceTimersByTimeAsync(50)
        expect(skydiveFix.built.followup).not.toHaveBeenCalled()
        expect(normalFix.built.followup).not.toHaveBeenCalled()

        // At 60ms, Skydive command dispatches while non-Skydive still waits its normal 300ms settle window.
        await vi.advanceTimersByTimeAsync(15)
        expect(skydiveFix.built.followup).toHaveBeenCalledTimes(1)
        expect(normalFix.built.followup).not.toHaveBeenCalled()

        // By 300ms, non-Skydive command also dispatches.
        await vi.advanceTimersByTimeAsync(240)
        expect(normalFix.built.followup).toHaveBeenCalledTimes(1)
      } finally {
        await skydiveFix.call.close()
        await normalFix.call.close()
        await skydiveFix.built.ctx.fiber.dispose()
        await normalFix.built.ctx.fiber.dispose()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('delegates Enter/undo instead of shortcutting and routes PageDown via Route A', async () => {
    const built = createTestAgent('skydive-arm-order')
    const hostCtx = new Context()
    const dispatchSkydiveReflexKey = vi.fn(async (_sid: string, _req: unknown): Promise<{ handled: boolean }> => ({ handled: true }))
    hostCtx.provide('avenloDesktopPulse', {
      current: () => ({ enabled: false, category: 'other', appName: 'msedge', focusDurationMs: 0, switchCount5m: 0, ideTerminalPingPong5m: 0, sampledAt: Date.now() }),
      subscribe: () => () => {},
      isEnabled: () => false,
      setEnabled: () => ({ enabled: false, category: 'other', appName: 'msedge', focusDurationMs: 0, switchCount5m: 0, ideTerminalPingPong5m: 0, sampledAt: Date.now() }),
      interruptForRedirect: vi.fn(() => true),
      dispatchSkydiveReflexKey,
    } as never)

    let events!: VoiceProviderEvents
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, ev) => {
        events = ev
        return {
          kind: 'aliyun',
          callId: 'arm-order-call',
          transport: 'aliyun-websocket',
          sessionOwned: false,
          speak: async () => {},
          cancelSpeech: async () => {},
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, ctx: hostCtx, turnSettleMs: 0 })
    const call = await registry.start({ sessionId: 'skydive-arm-order', skydive: true })
    try {
      events.onFinalTranscript?.('u-next', '下一页')
      await flushMicrotasks()
      expect(dispatchSkydiveReflexKey).toHaveBeenCalledWith('skydive-arm-order', expect.objectContaining({ kind: 'key', key: 'PageDown', label: '下一页' }))
      expect(typeof (dispatchSkydiveReflexKey.mock.calls[0]?.[1] as { traceId?: unknown } | undefined)?.traceId).toBe('string')
      expect(built.followup).not.toHaveBeenCalled()

      events.onFinalTranscript?.('u-enter', '回车')
      await flushMicrotasks()
      expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1)
      expect(built.followup).toHaveBeenCalledTimes(1)

      events.onFinalTranscript?.('u-undo', '撤回')
      await flushMicrotasks()
      expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1)
      expect(built.followup).toHaveBeenCalledTimes(2)
    } finally {
      await call.close()
      await built.ctx.fiber.dispose()
      await hostCtx.fiber.dispose()
    }
  })

  it('tracks async reflex completion by token: delivers deferred delegate/ack without reviving retired commands and drops superseded/invalidated reflexes', async () => {
    const built = createTestAgent('skydive-reflex-race')
    const hostCtx = new Context()
    type ReflexResult = { handled: boolean; reason?: string }
    const pendingKeys: Array<{ resolve: (value: ReflexResult) => void }> = []
    const dispatchSkydiveReflexKey = vi.fn(() => new Promise<ReflexResult>((resolve) => {
      pendingKeys.push({ resolve })
    }))
    const handleSkydivePlayControl = vi.fn(() => ({
      handled: true,
      phase: 'paused_for_human',
      gear: 'fast',
      spokenAck: '已暂停。',
    }))
    hostCtx.provide('avenloDesktopPulse', {
      current: () => ({ enabled: false, category: 'other', appName: 'msedge', focusDurationMs: 0, switchCount5m: 0, ideTerminalPingPong5m: 0, sampledAt: Date.now() }),
      subscribe: () => () => {},
      isEnabled: () => false,
      setEnabled: () => ({ enabled: false, category: 'other', appName: 'msedge', focusDurationMs: 0, switchCount5m: 0, ideTerminalPingPong5m: 0, sampledAt: Date.now() }),
      interruptForRedirect: vi.fn(() => true),
      dispatchSkydiveReflexKey,
      handleSkydivePlayControl,
    } as never)

    let events!: VoiceProviderEvents
    const sent: unknown[] = []
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, ev) => {
        events = ev
        return {
          kind: 'aliyun',
          callId: 'reflex-race-call',
          transport: 'aliyun-websocket',
          sessionOwned: false,
          speak: async () => {},
          cancelSpeech: async () => {},
          connect: async () => {},
          send: async (msg) => { sent.push(msg) },
          sendAudio: async () => {},
          close: async () => {},
        }
      },
    }

    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, ctx: hostCtx, turnSettleMs: 300 })
    const call = await registry.start({ sessionId: 'skydive-reflex-race', skydive: true })
    try {
      // 1. Deferred reflex completion for the active utterance (even with duplicate speech-start/stop for the same item) delegates cleanly.
      events.onEvent({ type: 'user.speech.started', itemId: 'r0' })
      events.onFinalTranscript?.('r0', '左')
      events.onEvent({ type: 'user.speech.started', itemId: 'r0' })
      events.onSpeechStopped?.('r0')
      pendingKeys.shift()?.resolve({ handled: false, reason: 'requires_control_review' })
      await flushMicrotasks()
      expect(built.followup).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(built.followup.mock.calls[0])).toContain('左')

      // 2. A late untagged speech_stopped shifts activeUtterance while awaiting IPC, yet activeReflexSeq still delivers spokenAck.
      events.onEvent({ type: 'user.speech.started', itemId: 'r1' })
      events.onSpeechStopped?.('r1')
      events.onFinalTranscript?.('r1', '下')
      events.onSpeechStopped?.()
      pendingKeys.shift()?.resolve({ handled: false, reason: 'blocked_command_surface' })
      await flushMicrotasks()
      expect(sent.some(m => JSON.stringify(m).includes('当前窗口不允许快捷操作。'))).toBe(true)

      // 3. Raw VAD onset alone never interrupts an in-flight reflex; verified barge-in speech supersedes it.
      sent.length = 0
      events.onEvent({ type: 'user.speech.started', itemId: 'r2a' })
      events.onFinalTranscript?.('r2a', '下')
      events.onEvent({ type: 'user.speech.started', itemId: 'barge-1' })
      events.onFinalTranscript?.('barge-1', '换成打开浏览器')
      await flushMicrotasks()
      pendingKeys.shift()?.resolve({ handled: false, reason: 'blocked_command_surface' })
      await flushMicrotasks()
      expect(sent.some(m => JSON.stringify(m).includes('当前窗口不允许快捷操作。'))).toBe(false)

      const followupsBeforeBarge2 = built.followup.mock.calls.length
      sent.length = 0
      events.onEvent({ type: 'user.speech.started', itemId: 'r2b' })
      events.onFinalTranscript?.('r2b', '上')
      events.onEvent({ type: 'user.speech.started', itemId: 'barge-2' })
      events.onFinalTranscript?.('barge-2', '打开设置')
      await flushMicrotasks()
      const followupsAfterBarge2 = built.followup.mock.calls.length
      // First entry is r2b ("上", superseded by standalone named-target command "打开设置") — must be dropped.
      pendingKeys.shift()?.resolve({ handled: false, reason: 'requires_control_review' })
      await flushMicrotasks()
      expect(built.followup.mock.calls.length).toBe(followupsAfterBarge2)
      expect(followupsAfterBarge2).toBeGreaterThanOrEqual(followupsBeforeBarge2)
      // Second entry is barge-2 ("打开设置") — must still settle normally on its own epoch.
      expect(pendingKeys).toHaveLength(1)
      pendingKeys.shift()?.resolve({ handled: true })
      await flushMicrotasks()
      expect(sent.some(m => JSON.stringify(m).includes('已打开设置'))).toBe(true)

      // 3. Explicit newer reflex override ("停") supersedes the earlier in-flight reflex and drops its late ack/delegate.
      sent.length = 0
      events.onEvent({ type: 'user.speech.started', itemId: 'r3' })
      events.onFinalTranscript?.('r3', '右')
      events.onEvent({ type: 'user.speech.started', itemId: 'r4' })
      events.onFinalTranscript?.('r4', '停')
      await flushMicrotasks()
      pendingKeys.shift()?.resolve({ handled: false, reason: 'blocked_command_surface' })
      await flushMicrotasks()
      expect(handleSkydivePlayControl).toHaveBeenCalledWith('skydive-reflex-race', 'pause')
      expect(sent.some(m => JSON.stringify(m).includes('当前窗口不允许快捷操作。'))).toBe(false)

      // 4. Explicit input invalidation (mute / transport reset) drops late reflex ack/delegate.
      sent.length = 0
      events.onEvent({ type: 'user.speech.started', itemId: 'r5' })
      events.onFinalTranscript?.('r5', '上')
      events.onInputInvalidated?.('r5')
      pendingKeys.shift()?.resolve({ handled: false, reason: 'blocked_command_surface' })
      await flushMicrotasks()
      expect(sent.some(m => JSON.stringify(m).includes('当前窗口不允许快捷操作。'))).toBe(false)
      expect(built.followup).toHaveBeenCalledTimes(1)
      expect(pendingKeys).toHaveLength(0)
    } finally {
      await call.close()
      await built.ctx.fiber.dispose()
      await hostCtx.fiber.dispose()
    }
  })

  it('never merges a non-pause/stop reflex into pending buffered speech when turnSettleMs > 0', async () => {
    vi.useFakeTimers()
    try {
      const built = createTestAgent('skydive-reflex-no-merge')
      const hostCtx = new Context()
      const dispatchSkydiveReflexKey = vi.fn(async (_sid: string, _req: unknown) => ({ handled: true }))
      const handleSkydivePlayControl = vi.fn(() => ({
        handled: true,
        phase: 'running',
        gear: 'turbo',
        spokenAck: '好，切到极速档！',
      }))
      hostCtx.provide('avenloDesktopPulse', {
        current: () => ({ enabled: false, category: 'other', appName: 'msedge', focusDurationMs: 0, switchCount5m: 0, ideTerminalPingPong5m: 0, sampledAt: Date.now() }),
        subscribe: () => () => {},
        isEnabled: () => false,
        setEnabled: () => ({ enabled: false, category: 'other', appName: 'msedge', focusDurationMs: 0, switchCount5m: 0, ideTerminalPingPong5m: 0, sampledAt: Date.now() }),
        interruptForRedirect: vi.fn(() => true),
        dispatchSkydiveReflexKey,
        handleSkydivePlayControl,
      } as never)

      let events!: VoiceProviderEvents
      const provider: VoiceProvider = {
        kind: 'aliyun',
        status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
        start: async (_input, ev) => {
          events = ev
          return {
            kind: 'aliyun',
            callId: 'reflex-no-merge-call',
            transport: 'aliyun-websocket',
            sessionOwned: false,
            speak: async () => {},
            cancelSpeech: async () => {},
            connect: async () => {},
            send: async () => {},
            sendAudio: async () => {},
            close: async () => {},
          }
        },
      }

      const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, ctx: hostCtx, turnSettleMs: 300 })
      const call = await registry.start({ sessionId: 'skydive-reflex-no-merge', skydive: true })
      try {
        // Buffer an uncommitted non-reflex utterance during the settle window.
        events.onFinalTranscript?.('buf-1', '打开 2048')
        await vi.advanceTimersByTimeAsync(20)
        expect(built.followup).not.toHaveBeenCalled()

        // A non-pause/stop key reflex arriving mid-settle must dispatch ONLY via reflex, never joinVoiceSegments into LLM.
        events.onFinalTranscript?.('buf-2', '左')
        await flushMicrotasks()
        await vi.advanceTimersByTimeAsync(120)
        await flushMicrotasks()
        expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1)
        expect(dispatchSkydiveReflexKey).toHaveBeenCalledWith('skydive-reflex-no-merge', expect.objectContaining({ kind: 'key', key: 'ArrowLeft', label: '左' }))
        expect(typeof (dispatchSkydiveReflexKey.mock.calls[0]?.[1] as { traceId?: unknown } | undefined)?.traceId).toBe('string')
        expect(built.followup).not.toHaveBeenCalled()

        // Same check for a non-pause/stop play_control reflex ("快点").
        events.onFinalTranscript?.('buf-3', '继续看页面')
        await vi.advanceTimersByTimeAsync(20)
        events.onFinalTranscript?.('buf-4', '快点')
        await flushMicrotasks()
        await vi.advanceTimersByTimeAsync(120)
        await flushMicrotasks()
        expect(handleSkydivePlayControl).toHaveBeenCalledExactlyOnceWith('skydive-reflex-no-merge', 'faster')
        expect(built.followup).not.toHaveBeenCalled()
      } finally {
        await call.close()
        await built.ctx.fiber.dispose()
        await hostCtx.fiber.dispose()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects cross-session Skydive/chat replacement with CALL_BUSY while allowing same-session redial', async () => {
    const chat = createTestAgent('chat-root')
    const sky = createTestAgent('avenlo-skydive-root')
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async input => ({
        kind: 'aliyun',
        callId: `call-${input.sessionId}`,
        transport: 'aliyun-websocket',
        sessionOwned: false,
        speak: async () => {},
        cancelSpeech: async () => {},
        connect: async () => {},
        send: async () => {},
        sendAudio: async () => {},
        close: async () => {},
      }),
    }
    const registry = new LiveCallRegistry(
      sid => (sid === 'chat-root' ? chat.agent : sid === 'avenlo-skydive-root' ? sky.agent : undefined),
      { aliyun: provider },
    )
    try {
      const chatCall = await registry.start({ sessionId: 'chat-root' })
      await expect(registry.start({ sessionId: 'avenlo-skydive-root', skydive: true }))
        .rejects.toMatchObject({ code: 'CALL_BUSY' })
      await chatCall.close()

      const skyCall = await registry.start({ sessionId: 'avenlo-skydive-root', skydive: true })
      await expect(registry.start({ sessionId: 'chat-root' }))
        .rejects.toMatchObject({ code: 'CALL_BUSY' })
      // Same-session redial replaces cleanly.
      const skyReplaced = await registry.start({ sessionId: 'avenlo-skydive-root', skydive: true })
      expect(skyReplaced.sessionId).toBe('avenlo-skydive-root')
      await skyCall.close()
      await skyReplaced.close()
    } finally {
      await registry.closeAll()
      await chat.ctx.fiber.dispose()
      await sky.ctx.fiber.dispose()
    }
  })

  it('classifies named open/click reflexes strictly and delegates ambiguous/not-found results', async () => {
    expect(classifySkydiveVoiceReflex('打开谷歌浏览器')).toEqual({ kind: 'open', name: '谷歌浏览器', label: '谷歌浏览器' })
    expect(classifySkydiveVoiceReflex('点击确认')).toEqual({ kind: 'click', name: '确认', label: '确认' })
    expect(classifySkydiveVoiceReflex('帮我点一下搜索')).toEqual({ kind: 'click', name: '搜索', label: '搜索' })
    expect(classifySkydiveVoiceReflex('打开设置')).toEqual({ kind: 'open', name: '设置', label: '设置' })
    expect(classifySkydiveVoiceReflex('点第一个')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('打开这个')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('不要打开chrome')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('请帮我打开桌面左上角非常长的一段应用程序名称')).toBeUndefined()

    for (const destructive of [
      '点击发送', '点击删除', '点清空', '点击付款', '点击支付', '点击提交',
      '点击卸载', '点击注销', '点击关机', '点击重启', '点击格式化', '点一下删除',
    ]) {
      expect(classifySkydiveVoiceReflex(destructive)).toBeUndefined()
    }
    for (const compound of [
      '点头', '点歌', '点外卖', '帮我点餐', '点菜', '点赞', '点名', '点评', '点燃', '点亮',
    ]) {
      expect(classifySkydiveVoiceReflex(compound)).toBeUndefined()
    }
    for (const multiClause of [
      '打开微信发消息', '打开记事本写字', '点击发给张三', '打开设置告诉我', '点击查一下',
    ]) {
      expect(classifySkydiveVoiceReflex(multiClause)).toBeUndefined()
    }

    const ctx = new Context()
    const dispatchSkydiveReflexKey = vi.fn()
    ctx.provide('avenloDesktopPulse', { dispatchSkydiveReflexKey })

    dispatchSkydiveReflexKey.mockResolvedValueOnce({ handled: false, reason: 'target_not_found' })
    expect(await executeSkydiveVoiceReflex(ctx, 's1', { kind: 'click', name: '某按钮', label: '某按钮' })).toEqual({ delegate: true })

    dispatchSkydiveReflexKey.mockResolvedValueOnce({ handled: false, reason: 'target_ambiguous' })
    expect(await executeSkydiveVoiceReflex(ctx, 's1', { kind: 'click', name: '确认', label: '确认' })).toEqual({ delegate: true })

    dispatchSkydiveReflexKey.mockResolvedValueOnce({ handled: true })
    expect(await executeSkydiveVoiceReflex(ctx, 's1', { kind: 'open', name: '谷歌浏览器', label: '谷歌浏览器' })).toEqual({
      delegate: false,
      spokenAck: '已打开谷歌浏览器',
    })
  })

  it('preserves multi-paragraph milestone replies in Skydive while keeping bare routine acks on commentary', async () => {
    const { SpokenPlaybackCoordinator } = await import('../src/controller-spoken.js')
    const channels: Array<{ text: string; channel: string }> = []
    const coordinator = new SpokenPlaybackCoordinator({
      callId: 'c-skydive-speech',
      t0: Date.now(),
      provider: { kind: 'aliyun', callId: 'c-skydive-speech', transport: 'aliyun-webrtc', sessionOwned: false } as never,
      agent: {} as never,
      isTerminated: () => false,
      syncSilentState: () => false,
      hasActiveWork: () => false,
      hasActiveDelegations: () => false,
      getPhase: () => 'listening',
      emitPhase: () => {},
      emitReplyTextOnly: () => {},
      getAudioSocket: () => undefined,
      detachAudio: () => {},
      fail: () => {},
      canStreamOwnedTurn: () => undefined,
      markSessionTurnWithTools: () => {},
      hasSessionTurnWithTools: () => true,
      markToolsDone: () => {},
      settleOwnedIdlePhase: () => {},
    })
    const spokenSet = new Set<string>()
    coordinator.coordinateDelegationTurnEnd({
      turn: 1,
      reasonKind: 'completed',
      usedTools: true,
      suppressRoutineSpeech: true,
      trace: undefined,
      results: [
        { liveId: 'd-quiet', text: '好了。' },
        { liveId: 'd-milestone', text: '好了。\n\n已经无法继续合并了，当前游戏结束！' },
      ],
      receipts: [],
      spokenLogicalResults: spokenSet,
      getDelegationGeneration: () => coordinator.speechCancellationGeneration,
      emitReceipt: () => {},
      fanout: (_ids, text, channel) => { channels.push({ text, channel }) },
    })
    expect(channels).toHaveLength(2)
    expect(channels[0]?.channel).toBe('commentary')
    expect(channels[1]?.channel).toBe('speakable')
    expect(channels[1]?.text).toContain('当前游戏结束')
  })
})
