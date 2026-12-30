import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, type ContentBlock, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import {
  LiveCallRegistry,
  hasVisualDeixis,
  interruptDesktopControlForVoice,
  shouldAttachLiveWatchFrames,
} from '../src/controller.ts'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.ts'
import { createTestAgent } from './test-doubles.ts'

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 16; i += 1) await Promise.resolve()
}

interface FakePulseHandle {
  readonly isLiveVisionActive: ReturnType<typeof vi.fn<(sessionId: string) => boolean>>
  readonly interruptForRedirect: ReturnType<typeof vi.fn<(sessionId: string, reason: 'voice_barge_in' | 'user_steer') => Promise<boolean> | boolean>>
  readonly peekWatchFrames: ReturnType<typeof vi.fn<(sessionId: string) => readonly {
    readonly capturedAt: number
    readonly target: string
    readonly madScore: number
    readonly pngBytes: Uint8Array
  }[]>>
  readonly captureWatchFrame: ReturnType<typeof vi.fn<() => Promise<readonly []>>>
  readonly saveImage: ReturnType<typeof vi.fn<(input: { data: Uint8Array; mediaType: string; name?: string }) => Promise<Extract<ContentBlock, { type: 'image' }>['attachment']>>>
}

function attachFakeDesktopPulse(
  hostCtx: Context,
  options: {
    liveVision?: boolean
    frames?: readonly { readonly capturedAt: number; readonly target: string; readonly madScore: number; readonly pngBytes: Uint8Array }[]
    interruptImpl?: (sessionId: string, reason: 'voice_barge_in' | 'user_steer') => Promise<boolean> | boolean
    pulseEnabled?: boolean
    captureSkydiveInitialFrame?: (sessionId: string, signal?: AbortSignal) => Promise<unknown>
  } = {},
): FakePulseHandle {
  const frames = options.frames ?? [
    { capturedAt: 1700000001000, target: 'screen', madScore: 0.42, pngBytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
  ]
  const isLiveVisionActive = vi.fn<(sessionId: string) => boolean>(() => options.liveVision ?? false)
  const interruptForRedirect = vi.fn<(sessionId: string, reason: 'voice_barge_in' | 'user_steer') => Promise<boolean> | boolean>(
    options.interruptImpl ?? (async () => true),
  )
  const peekWatchFrames = vi.fn(() => frames)
  const captureWatchFrame = vi.fn(async () => [] as const)
  let seq = 0
  const saveImage = vi.fn(async (input: { data: Uint8Array; mediaType: string; name?: string }) => {
    seq += 1
    return {
      attachmentId: `watch-att-${String(seq)}` as Extract<ContentBlock, { type: 'image' }>['attachment']['attachmentId'],
      mediaType: 'image/png' as const,
      bytes: input.data.byteLength,
      width: 1280,
      height: 720,
      ...(input.name === undefined ? {} : { name: input.name }),
    }
  })

  const pulseKey: string = 'avenloDesktopPulse'
  hostCtx.provide(pulseKey, {
    current: () => ({
      enabled: options.pulseEnabled ?? true,
      category: 'coding',
      paused: false,
      processTag: 'code',
      continuousCategoryMs: 180_000,
    }),
    isLiveVisionActive,
    interruptForRedirect,
    peekWatchFrames,
    captureWatchFrame,
    ...(options.captureSkydiveInitialFrame === undefined ? {} : { captureSkydiveInitialFrame: options.captureSkydiveInitialFrame }),
  })

  const attachmentsKey: string = 'attachments'
  hostCtx.provide(attachmentsKey, { saveImage })

  return { isLiveVisionActive, interruptForRedirect, peekWatchFrames, captureWatchFrame, saveImage }
}

async function createLiveCopilotFixture(options: {
  sessionId?: string
  sessionOwned?: boolean
  skydive?: true
  shareScreen?: boolean
  runningTurn?: number
  hostCtx?: Context
} = {}) {
  const sessionId = options.sessionId ?? 'skydive-copilot-session'
  const initialEvents: SessionEvent[] = options.runningTurn === undefined
    ? []
    : [{ type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: options.runningTurn } }]
  const built = createTestAgent(sessionId, initialEvents)
  if (options.runningTurn !== undefined) {
    built.setStatus('running')
  }
  let events!: VoiceProviderEvents
  let readScreenFrame: import('../src/provider/types.js').VoiceProviderStart['readScreenFrame']
  const speak = vi.fn(async (_text: string, _id: string) => {})
  const provider: VoiceProvider = {
    kind: 'aliyun',
    status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
    start: async (input, providerEvents) => {
      readScreenFrame = input.readScreenFrame
      events = providerEvents
      return {
        kind: 'aliyun',
        callId: 'call-skydive',
        transport: 'aliyun-websocket',
        sessionOwned: options.sessionOwned ?? true,
        speak,
        connect: async () => {},
        send: async () => {},
        sendAudio: async () => {},
        cancelSpeech: async () => {},
        close: async () => {},
      }
    },
  }
  const registry = new LiveCallRegistry(() => built.agent, {
    aliyun: provider,
    ...(options.hostCtx === undefined ? {} : { ctx: options.hostCtx }),
  })
  const call = await registry.start({
    sessionId,
    ...(options.skydive === undefined ? {} : { skydive: options.skydive }),
    ...(options.shareScreen === undefined ? {} : { shareScreen: options.shareScreen }),
  })
  return { ...built, call, events, speak, sessionId, readScreenFrame, registry }
}

describe('Voice Skydive real-time barge-in halt & automatic live vision co-pilot', () => {
  it('replaces tentative speech without dispatch, suppressing unsolicited Omni replies', async () => {
    const f = await createLiveCopilotFixture({ skydive: true, sessionOwned: false })
    const captions: string[] = []
    const unsubscribe = f.call.subscribe((event) => {
      if (event.type === 'transcript' && event.transcript) {
        captions.push(`${event.transcript.role}:${event.transcript.final ? 'final' : 'preview'}:${event.transcript.text}`)
      }
    })
    try {
      f.events.onEvent({ type: 'user.speech.started', itemId: 'u1' })
      const preview = (text: string): void => {
        f.events.onEvent({ type: 'input_transcript.added', item: { itemId: 'u1', text, snapshot: true } })
      }
      preview('打开游览器')
      preview('打开浏览器')
      preview('打开浏览器')
      expect(f.followup).not.toHaveBeenCalled()
      f.events.onSpeechStopped?.('u1')
      f.events.onEvent({ type: 'turn.created', responseId: 'early', turn: { role: 'assistant', transcript: '未授权' } })
      f.events.onEvent({ type: 'turn.delta', responseId: 'early', delta: '预览' })
      f.events.onEvent({ type: 'turn.done', responseId: 'early', turn: { role: 'assistant', transcript: '未授权预览' } })
      f.events.onFinalTranscript?.('u1', '打开浏览器。')
      preview('迟到的识别')
      await flushMicrotasks()
      expect(f.followup).not.toHaveBeenCalled()
      await f.events.onSkydiveToolCall?.({ callId: 'tc-u1', name: 'voice_delegate_task', args: '{"text":"打开游览器"}', speechItemId: 'u1' })
      await flushMicrotasks()
      expect(f.followup).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(f.followup.mock.calls[0])).not.toContain('游览器')
      expect(captions.filter(c => c.startsWith('user:'))).toEqual(['user:preview:打开游览器', 'user:preview:打开浏览器', 'user:final:打开浏览器。'])
    } finally {
      unsubscribe()
      await f.call.close()
      await f.ctx.fiber.dispose()
    }
  })

  it('streams granted literal fragments, clears on interruption and discards late responses', async () => {
    const f = await createLiveCopilotFixture({ skydive: true, sessionOwned: false })
    const captions: string[] = []
    const unsubscribe = f.call.subscribe((event) => {
      if (event.type === 'transcript') captions.push(event.transcript?.text ?? 'cleared')
    })
    try {
      f.events.onFinalTranscript?.('u1', '你好')
      f.events.onEvent({ type: 'turn.created', responseId: 'r1', turn: { role: 'assistant', transcript: '好' } })
      f.events.onEvent({ type: 'turn.delta', responseId: 'r1', delta: '好' })
      f.events.onEvent({ type: 'user.speech.started', itemId: 'u2' })
      f.events.onFinalTranscript?.('u2', '你好')
      f.events.onEvent({ type: 'turn.created', responseId: 'r2', turn: { role: 'assistant', transcript: '请' } })
      f.events.onEvent({ type: 'turn.delta', responseId: 'r1', delta: '迟到' })
      f.events.onEvent({ type: 'turn.done', responseId: 'r1', turn: { role: 'assistant', transcript: '旧结果' } })
      f.events.onEvent({ type: 'turn.delta', responseId: 'r2', delta: '说。' })
      f.events.onEvent({ type: 'turn.done', responseId: 'r2', turn: { role: 'assistant', transcript: '请说' } })
      expect(captions).toEqual(['你好', '好', '好好', 'cleared', '你好', '请', '请说。', '请说'])
    } finally {
      unsubscribe()
      await f.call.close()
      await f.ctx.fiber.dispose()
    }
  })

  it.each([false, true])('admits only final speech, never an earlier or later model proposal, sharing=%s', async (shareScreen) => {
    const hostCtx = new Context()
    const pulse = attachFakeDesktopPulse(hostCtx, { liveVision: true })
    const f = await createLiveCopilotFixture({ hostCtx, skydive: true, shareScreen, sessionOwned: false, runningTurn: 2 })
    try {
      expect(typeof f.readScreenFrame).toBe(shareScreen ? 'function' : 'undefined')
      f.events.onEvent({ type: 'user.speech.started', itemId: 'first' })
      f.events.onSpeechStopped?.('first')
      f.events.onEvent({
        type: 'delegation.created',
        item: { type: 'delegation', target: 'client', id: 'screen-task', content: [{ type: 'input_text', text: '找到表格中标注的两列' }] },
      })
      await flushMicrotasks()
      expect(f.steer).not.toHaveBeenCalled()
      f.events.onFinalTranscript?.('first', '只指出表格的第一列')
      f.events.onFinalTranscript?.('first', '重复回包')
      f.events.onEvent({
        type: 'delegation.created',
        item: { type: 'delegation', target: 'client', id: 'late-task', content: [{ type: 'input_text', text: '迟到的提案' }] },
      })
      await f.events.onSkydiveToolCall?.({ callId: 'tc-first', name: 'voice_delegate_task', args: '{"text":"标注的两列"}', speechItemId: 'first' })
      await flushMicrotasks()
      expect(f.steer).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(f.steer.mock.calls[0])).toContain('只指出表格的第一列')
      expect(JSON.stringify(f.steer.mock.calls[0])).not.toMatch(/标注的两列|重复回包|迟到的提案/u)
      f.events.onEvent({ type: 'user.speech.started', itemId: 'correction' })
      f.events.onFinalTranscript?.('correction', '暂停，先看左侧那一列')
      await f.events.onSkydiveToolCall?.({ callId: 'tc-corr', name: 'voice_delegate_task', args: '{"text":"先看左侧那一列"}', speechItemId: 'correction' })
      await flushMicrotasks()
      expect(f.steer).toHaveBeenCalledTimes(2)
      for (const [message] of f.steer.mock.calls) {
        expect(message.source).toMatchObject({ kind: 'avenlo-voice', skydive: true })
        expect(message.content.some(block => block.type === 'image')).toBe(false)
      }
      expect(pulse.saveImage).not.toHaveBeenCalled()
      expect(pulse.peekWatchFrames).not.toHaveBeenCalled()
    } finally { await f.call.close() }
  })

  it('invalidates pending speech on disconnect or recognition failure until fresh speech begins', async () => {
    const f = await createLiveCopilotFixture({ skydive: true, sessionOwned: false })
    try {
      f.events.onEvent({ type: 'user.speech.started', itemId: 'stale' })
      f.events.onInputInvalidated?.()
      f.events.onFinalTranscript?.('stale', '打开浏览器')
      f.events.onEvent({ type: 'user.speech.started', itemId: 'failed' })
      f.events.onInputInvalidated?.('failed')
      f.events.onFinalTranscript?.('failed', '点击确认')
      f.events.onEvent({ type: 'user.speech.started', itemId: 'new' })
      f.events.onFinalTranscript?.('stale', '打开浏览器')
      await flushMicrotasks()
      expect(f.followup).not.toHaveBeenCalled()
      f.events.onFinalTranscript?.('new', '查看窗口标题')
      await f.events.onSkydiveToolCall?.({ callId: 'tc-new', name: 'voice_delegate_task', args: '{"text":"查看窗口标题"}', speechItemId: 'new' })
      await flushMicrotasks()
      expect(f.followup).toHaveBeenCalledTimes(1)
    } finally { await f.call.close(); await f.ctx.fiber.dispose() }
  })

  it('marks the first Skydive task without leaking its origin to an ordinary Omni call', async () => {
    for (const skydive of [true, undefined] as const) {
      const f = await createLiveCopilotFixture({
        ...(skydive === undefined ? {} : { skydive }),
        sessionOwned: false,
        hostCtx: new Context(),
      })
      try {
        f.events.onFinalTranscript?.('first', '打开表格的筛选菜单')
        if (skydive) {
          await f.events.onSkydiveToolCall?.({ callId: 'tc-mark', name: 'voice_delegate_task', args: '{"text":"打开筛选"}', speechItemId: 'first' })
        }
        await flushMicrotasks()
        expect(f.followup).toHaveBeenCalledTimes(1)
        const src = f.followup.mock.calls[0]?.[0].source as Record<string, unknown>
        if (skydive) {
          expect(src).toMatchObject({ kind: 'avenlo-voice', skydive })
          expect(typeof src.traceId).toBe('string')
        } else {
          expect(src).toEqual({ kind: 'avenlo-voice' })
        }
        expect(f.readScreenFrame).toBeUndefined()
      } finally { await f.call.close() }
    }
  })

  it('accepts Aliyun single-model sessionOwned Skydive and rejects non-Aliyun providers', async () => {
    const f = await createLiveCopilotFixture({ skydive: true, sessionOwned: true })
    try {
      f.events.onEvent({ type: 'session.started', session: { id: 'single-model-sky' } })
      f.events.onFinalTranscript?.('sm-1', '打开记事本')
      await flushMicrotasks()
      expect(f.followup).toHaveBeenCalledTimes(1)
      expect(f.followup.mock.calls[0]?.[0].source).toMatchObject({ kind: 'user', form: 'voice-final', skydive: true })
    } finally {
      await f.call.close()
    }
    const { agent } = createTestAgent('non-aliyun-sky')
    const providerStart = vi.fn(async () => { throw new Error('provider-start-reached') })
    const nonAliyunRegistry = new LiveCallRegistry(() => agent, {
      prepareDial: async () => ({
        voice: 'alloy',
        sessionOwned: true,
        provider: {
          kind: 'openai-compatible',
          sessionOwned: true,
          status: async () => ({ kind: 'openai-compatible', ready: true, hasKey: true, voices: [] }),
          start: providerStart,
        },
      }),
    })
    await expect(nonAliyunRegistry.start({ sessionId: 'non-aliyun-sky', skydive: true }))
      .rejects.toThrow('provider-start-reached')
    expect(providerStart).toHaveBeenCalledTimes(1)
  })

  it('immediately calls interruptForRedirect(sessionId, voice_barge_in) on user.speech.started while desktop control is running', async () => {
    for (const sessionOwned of [true, false]) {
      const hostCtx = new Context()
      const pulse = attachFakeDesktopPulse(hostCtx, { liveVision: true })
      const f = await createLiveCopilotFixture({
        sessionId: sessionOwned ? 'barge-session-owned' : 'barge-omni',
        sessionOwned,
        runningTurn: 3,
        hostCtx,
      })
      try {
        f.events.onEvent({ type: 'user.speech.started', itemId: 'barge-1' })
        expect(pulse.interruptForRedirect).toHaveBeenCalledExactlyOnceWith(f.sessionId, 'voice_barge_in')
      } finally {
        await f.call.close()
      }
    }
  })

  it('also halts in-flight desktop control on push-to-talk press and never throws if interruptForRedirect rejects or throws', async () => {
    const stdoutDebugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const hostCtxReject = new Context()
    const loggerDebugSpy = vi.spyOn(hostCtxReject.logger, 'debug').mockImplementation(() => {})
    const pulseReject = attachFakeDesktopPulse(hostCtxReject, {
      liveVision: true,
      interruptImpl: async () => { throw new Error('driver offline') },
    })
    const f = await createLiveCopilotFixture({ sessionId: 'barge-reject', sessionOwned: true, runningTurn: 2, hostCtx: hostCtxReject })
    try {
      expect(() => f.call.setPushToTalk?.(true)).not.toThrow()
      expect(pulseReject.interruptForRedirect).toHaveBeenCalledExactlyOnceWith('barge-reject', 'voice_barge_in')
      await flushMicrotasks()
      expect(loggerDebugSpy).toHaveBeenCalled()
      expect(stdoutDebugSpy).not.toHaveBeenCalled()
    } finally {
      await f.call.close()
    }

    const hostCtxThrow = new Context()
    attachFakeDesktopPulse(hostCtxThrow, {
      liveVision: true,
      interruptImpl: () => { throw new Error('sync boom') },
    })
    expect(() => { interruptDesktopControlForVoice(hostCtxThrow, 'barge-sync') }).not.toThrow()
    stdoutDebugSpy.mockRestore()
  })

  it('automatically attaches hot live watch frames for non-deixis utterances when isLiveVisionActive is true, and skips when false', async () => {
    const utterance = '点右边那个按钮'
    expect(hasVisualDeixis(utterance)).toBe(false)

    // 1. Live vision active -> attaches hot watch frames and pulse tag even without deixis phrases.
    const activeCtx = new Context()
    const activePulse = attachFakeDesktopPulse(activeCtx, { liveVision: true })
    expect(shouldAttachLiveWatchFrames(activeCtx, 'live-on', utterance)).toBe(true)

    const activeCall = await createLiveCopilotFixture({
      sessionId: 'live-on',
      sessionOwned: true,
      runningTurn: 5,
      hostCtx: activeCtx,
    })
    try {
      activeCall.events.onFinalTranscript?.('asr-live-1', utterance)
      await flushMicrotasks()

      expect(activePulse.isLiveVisionActive).toHaveBeenCalledWith('live-on')
      expect(activePulse.peekWatchFrames).toHaveBeenCalledWith('live-on')
      expect(activePulse.saveImage).toHaveBeenCalledTimes(1)
      expect(activeCall.steer).toHaveBeenCalledTimes(2)

      const firstSteer = activeCall.steer.mock.calls[0]?.[0] as UserMessage
      const firstTextBlock = firstSteer.content[0]
      expect(firstTextBlock).toEqual({
        type: 'text',
        text: `${utterance}\n[桌面脉搏: category=coding, app=code, focus=3m]`,
      })

      const frameSteer = activeCall.steer.mock.calls[1]?.[0] as UserMessage
      expect(frameSteer.content.some(block => block.type === 'image')).toBe(true)
    } finally {
      await activeCall.call.close()
    }

    // 2. Live vision inactive -> non-deixis utterance must NOT attach watch frames or pulse tag.
    const inactiveCtx = new Context()
    const inactivePulse = attachFakeDesktopPulse(inactiveCtx, { liveVision: false })
    expect(shouldAttachLiveWatchFrames(inactiveCtx, 'live-off', utterance)).toBe(false)

    const inactiveCall = await createLiveCopilotFixture({
      sessionId: 'live-off',
      sessionOwned: true,
      runningTurn: 6,
      hostCtx: inactiveCtx,
    })
    try {
      inactiveCall.events.onFinalTranscript?.('asr-live-2', utterance)
      await flushMicrotasks()

      expect(inactivePulse.isLiveVisionActive).toHaveBeenCalledWith('live-off')
      expect(inactivePulse.peekWatchFrames).not.toHaveBeenCalled()
      expect(inactivePulse.saveImage).not.toHaveBeenCalled()
      expect(inactiveCall.steer).toHaveBeenCalledTimes(1)
      expect(inactiveCall.steer.mock.calls[0]?.[0].content).toEqual([{ type: 'text', text: utterance }])
    } finally {
      await inactiveCall.call.close()
    }
  })

  it('keeps explicit visual deixis attachment working when isLiveVisionActive is false and preserves session-owned speech attribution', async () => {
    const hostCtx = new Context()
    const pulse = attachFakeDesktopPulse(hostCtx, { liveVision: false })
    const f = await createLiveCopilotFixture({
      sessionId: 'deixis-keep',
      sessionOwned: true,
      hostCtx,
    })
    try {
      // Simulate a real AgentLoop synchronously transitioning idle -> running + opening turn 1 on followup.
      f.followup.mockImplementationOnce(() => {
        f.setStatus('running')
        f.ctx.emit('session/event', f.session, { type: 'turn/start', seq: SessionSeq(1), time: 2, data: { turn: 1 } })
      })
      f.events.onFinalTranscript?.('asr-deixis', '你看这个报错怎么修')
      await flushMicrotasks()

      expect(pulse.peekWatchFrames).toHaveBeenCalledWith('deixis-keep')
      expect(f.followup).toHaveBeenCalledTimes(1)
      expect(f.steer).toHaveBeenCalledTimes(1)

      const userMsg = f.followup.mock.calls[0]?.[0] as UserMessage
      const watchMsg = f.steer.mock.calls[0]?.[0] as UserMessage
      expect(watchMsg.content.some(block => block.type === 'image')).toBe(true)

      // Claiming both the voice utterance AND its attached watch-frame context must still attribute turn 1 to voice!
      f.ctx.emit('agent/inbox/claimed', { agent: f.agent, message: userMsg, turn: 1 })
      f.ctx.emit('agent/inbox/claimed', { agent: f.agent, message: watchMsg, turn: 1 })
      f.ctx.emit('session/event', f.session, {
        type: 'assistant/message',
        seq: SessionSeq(2),
        time: 3,
        data: {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: 'text', text: '把空指针检查补上就能通过。' }],
            source: { provider: 'fake', model: 'fake' },
          }),
          stream: [],
        },
        surfaceOp: 'append',
      })
      f.ctx.emit('session/event', f.session, {
        type: 'turn/end',
        seq: SessionSeq(3),
        time: 4,
        data: { turn: 1, reason: { kind: 'completed' } },
      })
      await flushMicrotasks()

      expect(f.speak).toHaveBeenCalledExactlyOnceWith('把空指针检查补上就能通过。', expect.any(String))
    } finally {
      await f.call.close()
    }
  })

  it('invokes interruptForRedirect before steering a running turn on both session-owned and Omni paths, and safely tolerates missing avenloDesktopPulse', async () => {
    // 1. Omni delegation steering path with liveVision active: interruptForRedirect runs BEFORE agent.steer, and attaches watch frames.
    const omniCtx = new Context()
    const callOrder: string[] = []
    const omniPulse = attachFakeDesktopPulse(omniCtx, {
      liveVision: true,
      interruptImpl: async () => {
        callOrder.push('interrupt')
        return true
      },
    })
    const omni = await createLiveCopilotFixture({
      sessionId: 'steer-omni',
      sessionOwned: false,
      runningTurn: 9,
      hostCtx: omniCtx,
    })
    omni.steer.mockImplementation(() => { callOrder.push('steer') })
    try {
      omni.events.onFinalTranscript?.('asr-omni-steer', '停一下，帮我保存文件')
      await flushMicrotasks()

      expect(omniPulse.interruptForRedirect).toHaveBeenCalledWith('steer-omni', 'voice_barge_in')
      expect(callOrder[0]).toBe('interrupt')
      expect(callOrder[1]).toBe('steer')
      expect(omni.steer).toHaveBeenCalledTimes(2)
      const firstHandoff = omni.steer.mock.calls[0]?.[0].content[0]
      expect(firstHandoff?.type === 'text' ? firstHandoff.text : '').toContain('[桌面脉搏: category=coding, app=code, focus=3m]')
      expect(omni.steer.mock.calls[1]?.[0].content.some(block => block.type === 'image')).toBe(true)
    } finally {
      await omni.call.close()
    }

    // 2. Missing avenloDesktopPulse service: barge-in + steer must succeed cleanly without throwing.
    const bareCtx = new Context()
    expect(shouldAttachLiveWatchFrames(bareCtx, 'bare-session', '点右边那个按钮')).toBe(false)
    expect(() => { interruptDesktopControlForVoice(bareCtx, 'bare-session') }).not.toThrow()

    const bare = await createLiveCopilotFixture({
      sessionId: 'bare-session',
      sessionOwned: true,
      runningTurn: 11,
      hostCtx: bareCtx,
    })
    try {
      expect(() => { bare.events.onEvent({ type: 'user.speech.started', itemId: 'bare-barge' }) }).not.toThrow()
      expect(() => { bare.events.onFinalTranscript?.('bare-final', '点右边那个按钮') }).not.toThrow()
      await flushMicrotasks()

      expect(bare.steer).toHaveBeenCalledTimes(1)
      expect(bare.steer.mock.calls[0]?.[0].content).toEqual([{ type: 'text', text: '点右边那个按钮' }])
    } finally {
      await bare.call.close()
    }
  })

  it('attaches fresh initial primary-screen frame directly to Skydive handoff and drops stale capture on barge-in', async () => {
    const hostCtx = new Context()
    let gate = Promise.withResolvers<undefined>()
    let captureCalls = 0
    const captureSkydiveInitialFrame = vi.fn(async (_sid: string) => {
      const idx = ++captureCalls
      if (idx === 2) await gate.promise
      return {
        attachment: {
          attachmentId: `skydive-init-${String(idx)}` as Extract<ContentBlock, { type: 'image' }>['attachment']['attachmentId'],
          mediaType: 'image/jpeg' as const,
          bytes: 4096,
          width: 1280,
          height: 720,
          name: 'avenlo-skydive-initial.jpg',
        },
        target: 'screen' as const,
        width: 1280,
        height: 720,
        activeWindow: { processName: 'msedge.exe', title: 'Settings' },
        captureMs: 28,
      }
    })
    const basePulse = attachFakeDesktopPulse(hostCtx, { liveVision: true, captureSkydiveInitialFrame })

    const f = await createLiveCopilotFixture({ hostCtx, skydive: true, sessionOwned: false })
    try {
      // 1. Fresh Skydive command captures and attaches primary-screen JPEG right on Turn 1 without touching watch buffers!
      f.events.onEvent({ type: 'user.speech.started', itemId: 'u-init-1' })
      f.events.onFinalTranscript?.('u-init-1', '点击设置')
      await f.events.onSkydiveToolCall?.({ callId: 'tc-init-1', name: 'voice_delegate_task', args: '{"text":"点击设置"}', speechItemId: 'u-init-1' })
      await flushMicrotasks()
      expect(captureSkydiveInitialFrame).toHaveBeenCalledTimes(1)
      expect(basePulse.peekWatchFrames).not.toHaveBeenCalled()
      expect(f.followup).toHaveBeenCalledTimes(1)
      const firstMsg = f.followup.mock.calls[0]?.[0] as UserMessage
      const firstSrc = firstMsg.source as Record<string, unknown>
      expect(firstSrc).toMatchObject({ kind: 'avenlo-voice', skydive: true })
      expect(typeof firstSrc.traceId).toBe('string')
      expect(firstMsg.content.some(block => block.type === 'image')).toBe(true)
      const textBlock = firstMsg.content.find(block => block.type === 'text')
      expect(textBlock?.type === 'text' ? textBlock.text : '').toContain('target="screen" 1280x720')

      // 2. If user barges in while captureSkydiveInitialFrame is still in flight, stale utterance is cleanly dropped!
      f.events.onEvent({ type: 'user.speech.started', itemId: 'u-stale-2' })
      f.events.onFinalTranscript?.('u-stale-2', '打开旧页面')
      await f.events.onSkydiveToolCall?.({ callId: 'tc-stale-2', name: 'voice_delegate_task', args: '{"text":"打开旧页面"}', speechItemId: 'u-stale-2' })
      await flushMicrotasks()
      expect(captureSkydiveInitialFrame).toHaveBeenCalledTimes(2)
      expect(f.followup).toHaveBeenCalledTimes(1)
      f.events.onEvent({ type: 'user.speech.started', itemId: 'u-fresh-3' })
      gate.resolve(undefined)
      await flushMicrotasks()
      expect(f.followup).toHaveBeenCalledTimes(1)
      gate = Promise.withResolvers<undefined>()
      f.events.onFinalTranscript?.('u-fresh-3', '关闭弹窗')
      await f.events.onSkydiveToolCall?.({ callId: 'tc-fresh-3', name: 'voice_delegate_task', args: '{"text":"关闭弹窗"}', speechItemId: 'u-fresh-3' })
      await flushMicrotasks()
      expect(f.followup).toHaveBeenCalledTimes(2)
      const secondPayload = JSON.stringify(f.followup.mock.calls[1])
      expect(secondPayload).toContain('<input>关闭弹窗</input>')
      expect(secondPayload).toContain('skydive-init-3')
      expect(secondPayload).not.toContain('<input>打开旧页面</input>')
      expect(secondPayload).not.toContain('skydive-init-2')
    } finally {
      await f.call.close()
      await f.ctx.fiber.dispose()
    }
  })

  it('keeps active Skydive command intact on raw VAD, noise, and greeting, and steers cleanly on a real replacement command', async () => {
    const hostCtx = new Context()
    const pulse = attachFakeDesktopPulse(hostCtx, { liveVision: true })
    const f = await createLiveCopilotFixture({ hostCtx, skydive: true, sessionOwned: false })
    const removeSpy = vi.spyOn(f.agent.inbox, 'remove')
    try {
      // Simulate a real AgentLoop moving idle -> running and opening turn 1 when the initial Skydive command is dispatched.
      f.followup.mockImplementationOnce(() => {
        f.setStatus('running')
        f.ctx.emit('session/event', f.session, { type: 'turn/start', seq: SessionSeq(1), time: 2, data: { turn: 1 } })
      })
      f.events.onEvent({ type: 'user.speech.started', itemId: 'u-cmd-1' })
      f.events.onFinalTranscript?.('u-cmd-1', '打开设置')
      await f.events.onSkydiveToolCall?.({ callId: 'tc-cmd-1', name: 'voice_delegate_task', args: '{"text":"打开设置"}', speechItemId: 'u-cmd-1' })
      await flushMicrotasks()

      expect(f.followup).toHaveBeenCalledTimes(1)
      const firstMsg = f.followup.mock.calls[0]?.[0] as UserMessage
      expect(f.registry.currentSkydiveInstruction(f.sessionId, firstMsg.id)).toBe('打开设置')
      expect(pulse.interruptForRedirect).not.toHaveBeenCalled()

      // Raw VAD + noise transcript must neither interrupt desktop control nor retire the active command.
      f.events.onEvent({ type: 'user.speech.started', itemId: 'u-noise-2' })
      f.events.onFinalTranscript?.('u-noise-2', '嗯')
      await flushMicrotasks()
      expect(pulse.interruptForRedirect).not.toHaveBeenCalled()
      expect(removeSpy).not.toHaveBeenCalled()
      expect(f.steer).not.toHaveBeenCalled()
      expect(f.registry.currentSkydiveInstruction(f.sessionId, firstMsg.id)).toBe('打开设置')

      // Raw VAD + greeting must also leave the active command untouched.
      f.events.onEvent({ type: 'user.speech.started', itemId: 'u-greet-3' })
      f.events.onFinalTranscript?.('u-greet-3', '你好')
      await flushMicrotasks()
      expect(pulse.interruptForRedirect).not.toHaveBeenCalled()
      expect(removeSpy).not.toHaveBeenCalled()
      expect(f.steer).not.toHaveBeenCalled()
      expect(f.registry.currentSkydiveInstruction(f.sessionId, firstMsg.id)).toBe('打开设置')

      // A real replacement command interrupts and steers cleanly.
      f.events.onEvent({ type: 'user.speech.started', itemId: 'u-replace-4' })
      f.events.onFinalTranscript?.('u-replace-4', '关闭窗口')
      await f.events.onSkydiveToolCall?.({ callId: 'tc-rep-4', name: 'voice_delegate_task', args: '{"text":"关闭窗口"}', speechItemId: 'u-replace-4' })
      await flushMicrotasks()
      expect(f.steer).toHaveBeenCalledTimes(1)
      const replacementMsg = f.steer.mock.calls[0]?.[0] as UserMessage
      expect(JSON.stringify(replacementMsg)).toContain('<input>关闭窗口</input>')
      expect(pulse.interruptForRedirect).toHaveBeenCalledExactlyOnceWith(f.sessionId, 'voice_barge_in')
      expect(f.registry.currentSkydiveInstruction(f.sessionId, firstMsg.id)).toBeUndefined()
      expect(f.registry.currentSkydiveInstruction(f.sessionId, replacementMsg.id)).toBe('关闭窗口')
    } finally {
      removeSpy.mockRestore()
      await f.call.close()
      await f.ctx.fiber.dispose()
    }
  })

  it('holds in-flight Skydive command across raw VAD noise and flushes with captured frame once noise clears', async () => {
    const hostCtx = new Context()
    const gate = Promise.withResolvers<undefined>()
    const captureSkydiveInitialFrame = vi.fn(async () => {
      await gate.promise
      return {
        attachment: {
          attachmentId: 'skydive-noise-hold-1' as Extract<ContentBlock, { type: 'image' }>['attachment']['attachmentId'],
          mediaType: 'image/jpeg' as const,
          bytes: 2048,
          width: 1280,
          height: 720,
          name: 'avenlo-skydive-initial.jpg',
        },
        target: 'screen' as const,
        width: 1280,
        height: 720,
        activeWindow: { processName: 'msedge.exe', title: 'Settings' },
        captureMs: 22,
      }
    })
    attachFakeDesktopPulse(hostCtx, { liveVision: true, captureSkydiveInitialFrame })

    const f = await createLiveCopilotFixture({ hostCtx, skydive: true, sessionOwned: false })
    try {
      f.events.onEvent({ type: 'user.speech.started', itemId: 'u-cmd' })
      f.events.onFinalTranscript?.('u-cmd', '点击设置')
      await f.events.onSkydiveToolCall?.({ callId: 'tc-cmd', name: 'voice_delegate_task', args: '{"text":"点击设置"}', speechItemId: 'u-cmd' })
      await flushMicrotasks()
      expect(captureSkydiveInitialFrame).toHaveBeenCalledTimes(1)
      expect(f.followup).not.toHaveBeenCalled()

      // Raw VAD for noise starts before initial frame capture resolves.
      f.events.onEvent({ type: 'user.speech.started', itemId: 'u-noise' })
      gate.resolve(undefined)
      await flushMicrotasks()
      // Held while u-noise is still open (not prematurely dispatched and not dropped).
      expect(f.followup).not.toHaveBeenCalled()

      // Noise transcript closes u-noise and immediately flushes the held command with its captured frame.
      f.events.onFinalTranscript?.('u-noise', '嗯')
      await flushMicrotasks()
      expect(f.followup).toHaveBeenCalledTimes(1)
      const payload = JSON.stringify(f.followup.mock.calls[0])
      expect(payload).toContain('<input>点击设置</input>')
      expect(payload).toContain('skydive-noise-hold-1')
    } finally {
      await f.call.close()
      await f.ctx.fiber.dispose()
    }
  })

  it('P1-D: cancels deferred Skydive command on stop reflex even before skydiveCommand is bound', async () => {
    const hostCtx = new Context()
    const gate = Promise.withResolvers<undefined>()
    const captureSkydiveInitialFrame = vi.fn(async () => {
      await gate.promise
      return undefined
    })
    attachFakeDesktopPulse(hostCtx, { liveVision: true, captureSkydiveInitialFrame })

    const f = await createLiveCopilotFixture({ hostCtx, skydive: true, sessionOwned: false })
    try {
      f.events.onEvent({ type: 'user.speech.started', itemId: 'u-a' })
      f.events.onFinalTranscript?.('u-a', '点击设置')
      await f.events.onSkydiveToolCall?.({ callId: 'tc-a', name: 'voice_delegate_task', args: '{"text":"点击设置"}', speechItemId: 'u-a' })
      await flushMicrotasks()
      f.events.onEvent({ type: 'user.speech.started', itemId: 'u-b' })
      gate.resolve(undefined)
      await flushMicrotasks()
      expect(f.followup).not.toHaveBeenCalled()

      f.events.onFinalTranscript?.('u-b', '停止')
      await flushMicrotasks()
      f.events.onEvent({ type: 'user.speech.started', itemId: 'u-c' })
      f.events.onFinalTranscript?.('u-c', '嗯')
      await flushMicrotasks()
      expect(f.followup).not.toHaveBeenCalled()
    } finally {
      await f.call.close()
      await f.ctx.fiber.dispose()
    }
  })

  it('P1-D: cancels deferred Skydive command on buffered replacement with turnSettleMs > 0', async () => {
    vi.useFakeTimers()
    const hostCtx = new Context()
    const gate = Promise.withResolvers<undefined>()
    const captureSkydiveInitialFrame = vi.fn(async () => {
      await gate.promise
      return undefined
    })
    attachFakeDesktopPulse(hostCtx, { liveVision: true, captureSkydiveInitialFrame })
    const built = createTestAgent('skydive-p1d-settle')
    let events!: VoiceProviderEvents
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, providerEvents) => {
        events = providerEvents
        return {
          kind: 'aliyun',
          callId: 'call-p1d-settle',
          transport: 'aliyun-websocket',
          sessionOwned: false,
          speak: vi.fn(async () => {}),
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, ctx: hostCtx, turnSettleMs: 60 })
    const call = await registry.start({ sessionId: 'skydive-p1d-settle', skydive: true })
    try {
      events.onEvent({ type: 'user.speech.started', itemId: 'u-a' })
      events.onFinalTranscript?.('u-a', '点击设置')
      const tcA = events.onSkydiveToolCall?.({ callId: 'tc-pa', name: 'voice_delegate_task', args: '{"text":"点击设置"}', speechItemId: 'u-a' })
      await vi.advanceTimersByTimeAsync(120)
      await tcA
      await flushMicrotasks()
      expect(captureSkydiveInitialFrame).toHaveBeenCalledTimes(1)
      events.onEvent({ type: 'user.speech.started', itemId: 'u-b' })
      gate.resolve(undefined)
      await flushMicrotasks()
      expect(built.followup).not.toHaveBeenCalled()

      // u-b buffers inside turnSettleMs; u-c noise before settle must never resurrect u-a.
      events.onFinalTranscript?.('u-b', '关闭窗口')
      events.onEvent({ type: 'user.speech.started', itemId: 'u-c' })
      events.onFinalTranscript?.('u-c', '嗯')
      await flushMicrotasks()
      expect(built.followup).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(3500)
      await events.onSkydiveToolCall?.({ callId: 'tc-pb', name: 'voice_delegate_task', args: '{"text":"关闭窗口"}', speechItemId: 'u-b' })
      await flushMicrotasks()
      expect(built.followup).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(built.followup.mock.calls[0])).toContain('<input>关闭窗口</input>')
      expect(JSON.stringify(built.followup.mock.calls[0])).not.toContain('<input>点击设置</input>')
    } finally {
      await call.close()
      await built.ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('P0-3: dispatches merged multi-segment Skydive ASR commands instead of silently dropping them', async () => {
    vi.useFakeTimers()
    const hostCtx = new Context()
    const built = createTestAgent('skydive-p03-merged')
    let events!: VoiceProviderEvents
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, providerEvents) => {
        events = providerEvents
        return {
          kind: 'aliyun',
          callId: 'call-p03-merged',
          transport: 'aliyun-websocket',
          sessionOwned: false,
          speak: vi.fn(async () => {}),
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, ctx: hostCtx, turnSettleMs: 60 })
    const call = await registry.start({ sessionId: 'skydive-p03-merged', skydive: true })
    try {
      events.onEvent({ type: 'user.speech.started', itemId: 's1' })
      events.onSpeechStopped?.('s1')
      events.onFinalTranscript?.('s1', '打开')
      events.onEvent({ type: 'user.speech.started', itemId: 's2' })
      events.onSpeechStopped?.('s2')
      events.onFinalTranscript?.('s2', '浏览器')

      await vi.advanceTimersByTimeAsync(3500)
      await events.onSkydiveToolCall?.({ callId: 'tc-m', name: 'voice_delegate_task', args: '{"text":"打开浏览器"}', speechItemId: 's2' })
      await flushMicrotasks()
      expect(built.followup).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(built.followup.mock.calls[0])).toContain('<input>打开浏览器</input>')
    } finally {
      await call.close()
      await built.ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('P1-11: flushes deferredAgentDispatch after 350ms grace when follow-up segment stops without a final transcript', async () => {
    vi.useFakeTimers()
    const hostCtx = new Context()
    const gate = Promise.withResolvers<undefined>()
    const captureSkydiveInitialFrame = vi.fn(async () => {
      await gate.promise
      return undefined
    })
    attachFakeDesktopPulse(hostCtx, { liveVision: true, captureSkydiveInitialFrame })

    const f = await createLiveCopilotFixture({ hostCtx, skydive: true, sessionOwned: false })
    try {
      f.events.onEvent({ type: 'user.speech.started', itemId: 's1' })
      f.events.onFinalTranscript?.('s1', '点击设置')
      await f.events.onSkydiveToolCall?.({ callId: 'tc-s1', name: 'voice_delegate_task', args: '{"text":"点击设置"}', speechItemId: 's1' })
      await flushMicrotasks()
      expect(captureSkydiveInitialFrame).toHaveBeenCalledTimes(1)

      // Follow-up segment s2 starts before frame capture resolves, holding s1 in deferredAgentDispatch.
      f.events.onEvent({ type: 'user.speech.started', itemId: 's2' })
      gate.resolve(undefined)
      await flushMicrotasks()
      expect(f.followup).not.toHaveBeenCalled()

      // s2 stops and drops its final transcript -> s1 stays held during grace, then flushes at 350ms.
      f.events.onSpeechStopped?.('s2')
      await vi.advanceTimersByTimeAsync(300)
      await flushMicrotasks()
      expect(f.followup).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(60)
      await flushMicrotasks()
      expect(f.followup).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(f.followup.mock.calls[0])).toContain('<input>点击设置</input>')
    } finally {
      await f.call.close()
      await f.ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })
})
