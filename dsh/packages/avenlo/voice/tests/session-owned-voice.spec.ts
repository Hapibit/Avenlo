import { describe, expect, it, vi } from 'vitest'
import { Duplex } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { agentEvents } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentStatus } from '@deepseek-ai/dsh-agent'
import AgentLoop, { turnBoundaryProjectionDefinition } from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import GoalService from '@deepseek-ai/dsh-goal'
import * as goalDriver from '@deepseek-ai/dsh-goal-round-driver'
import {
  createAssistantMessage,
  createUserMessage,
  LlmAdapter,
  LlmAttemptId,
  ToolCallId,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId, SessionSeq, type SessionEvent, type UserMessage } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as toolGoal from '@deepseek-ai/dsh-tool-goal'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.ts'
import { LiveCallRegistry, type LiveUiEvent } from '../src/controller.ts'
import { LIVE_HEAR_COMMAND } from '../src/ids.ts'
import { createTestAgent } from './test-doubles.ts'

async function settle() { for (let i = 0; i < 20; i++) await Promise.resolve() }

async function fixture(
  openTurn = false, sessionOwned = true, options: { streaming?: boolean; hostCtx?: Context; turnSettleMs?: number } = {},
) {
  const initialEvents: SessionEvent[] = openTurn
    ? [{ type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 7 } }]
    : []
  const built = createTestAgent('session', initialEvents)
  const { agent, ctx, session, followup } = built
  let providerEvents!: VoiceProviderEvents
  const speak = vi.fn(async (_text: string, _id: string) => {})
  const speakSegment = vi.fn(async (_text: string, _id: string, _opts?: { finish?: boolean }) => {})
  const finishSpeech = vi.fn(async (_id: string) => {})
  const send = vi.fn(async (_msg?: unknown) => {})
  const cancelSpeech = vi.fn(async () => {})
  const provider: VoiceProvider = { kind: 'aliyun', status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
    start: async (_input, events) => {
      providerEvents = events
      return {
        kind: 'aliyun',
        callId: 'call',
        transport: 'aliyun-websocket',
        sessionOwned,
        speak,
        ...(options.streaming ? { speakSegment, finishSpeech } : {}),
        cancelSpeech,
        connect: async () => {},
        send,
        sendAudio: async () => {},
        close: async () => {},
      }
    },
  }
  const registry = new LiveCallRegistry(() => agent, {
    aliyun: provider,
    ...(options.turnSettleMs === undefined ? {} : { turnSettleMs: options.turnSettleMs }),
    ...(options.hostCtx ? { ctx: options.hostCtx } : {}),
  })
  const call = await registry.start({ sessionId: 'session' })
  const ui: LiveUiEvent[] = []
  call.subscribe(event => ui.push(event))
  const claim = (index: number, turn: number) => {
    const message = followup.mock.calls[index]?.[0]
    if (!message) throw new Error(`missing followup at ${String(index)}`)
    ctx.emit('agent/inbox/claimed', { agent, message, turn })
  }
  const reply = (turn: number, text: string, seq = 1) => { ctx.emit('session/event', session, {
    type: 'assistant/message',
    seq: SessionSeq(seq),
    time: seq,
    data: {
      turn,
      step: 1,
      message: createAssistantMessage({ content: text ? [{ type: 'text', text }] : [], source: { provider: 'fake', model: 'fake' } }),
      stream: [],
    },
    surfaceOp: 'append',
  }) }
  const end = (turn: number, kind: 'completed' | 'interrupted' | 'aborted' | 'error' = 'completed') => { ctx.emit('session/event', session, {
    type: 'turn/end',
    seq: SessionSeq(99),
    time: 99,
    data: {
      turn,
      reason: kind === 'error'
        ? { kind: 'error', error: { message: 'failed', code: 'ERR' } }
        : kind === 'aborted'
          ? { kind: 'aborted', reason: { kind: 'legacy' } }
          : { kind },
    },
  }) }
  return {
    call, providerEvents, followup, speak, speakSegment, finishSpeech, send, cancelSpeech, ui, claim, reply, end, ctx, session, agent,
  }
}

describe('session owned speech', () => {
  const handbookQuestion = '手册里写的周末值班要去哪个会议室？'
  const handbookAnswer = '周末值班去海棠厅。'
  const handbookDetails = '知识库中有文件《云杉值班手册.md》，已检索到对应条目。\n\n我核对了值班地点和出处。'

  it('speaks the marked answer in the third paragraph once and keeps the full text and citation', async () => {
    const f = await fixture()
    const fallback = vi.spyOn(f.agent, 'tryGenerateEphemeral')
    const reply = `${handbookDetails}\n\n**答案：** ${handbookAnswer}\n\n来源：云杉值班手册.md，第 1–3 行。`
    try {
      f.providerEvents.onFinalTranscript!('handbook', handbookQuestion)
      f.claim(0, 1)
      f.reply(1, reply)
      await settle()
      expect(f.speak).not.toHaveBeenCalled()
      f.end(1)
      f.end(1)
      await settle()
      expect(fallback).not.toHaveBeenCalled()
      expect(f.speak).toHaveBeenCalledExactlyOnceWith(handbookAnswer, expect.any(String))
      expect(f.ui).toContainEqual({ type: 'transcript', transcript: { role: 'assistant', text: reply, turn: 1, final: true } })
    } finally {
      await f.call.close()
    }
  })

  it('asks the same agent once to select a grounded oral answer when no field is present', async () => {
    const f = await fixture()
    const reply = `${handbookDetails}\n\n${handbookAnswer}\n\n来源：云杉值班手册.md，第 1–3 行。`
    const fallback = vi.spyOn(f.agent, 'tryGenerateEphemeral').mockResolvedValue({ kind: 'text', text: handbookAnswer })
    try {
      f.providerEvents.onFinalTranscript!('unmarked', handbookQuestion)
      f.claim(0, 1)
      f.reply(1, reply)
      f.end(1)
      f.end(1)
      await settle()
      expect(fallback).toHaveBeenCalledOnce()
      expect(fallback.mock.lastCall?.[0].prompt).toContain(handbookQuestion)
      expect(fallback.mock.lastCall?.[0].prompt).toContain(handbookAnswer)
      expect(f.speak).toHaveBeenCalledExactlyOnceWith(handbookAnswer, expect.any(String))
    } finally {
      await f.call.close()
    }
  })

  it('speaks an original sentence when the model returns a candidate number', async () => {
    const f = await fixture()
    const opening = '知识库中有云杉值班手册。'
    const selection = vi.spyOn(f.agent, 'tryGenerateEphemeral').mockResolvedValue({ kind: 'text', text: '候选编号：[2]' })
    try {
      f.providerEvents.onFinalTranscript!('numbered-answer', handbookQuestion)
      f.claim(0, 1)
      f.reply(1, `${opening}\n\n${handbookAnswer}\n\n来源：云杉值班手册.md，第 1–3 行。`)
      f.end(1)
      await settle()
      expect(selection).toHaveBeenCalledOnce()
      expect(selection.mock.lastCall?.[0].prompt).toContain(`2. ${JSON.stringify(handbookAnswer)}`)
      expect(f.speak).toHaveBeenCalledExactlyOnceWith(handbookAnswer, expect.any(String))
    } finally {
      await f.call.close()
    }
  })

  it('includes a relevant middle paragraph from a report beyond the transient prompt limit', async () => {
    const f = await fixture()
    const filler = Array.from({ length: 500 }, (_, index) =>
      `已归档第 ${index} 项工作，涉及后续例行安排和跨部门交接。\n\n`).join('')
    const reply = `工作情况。\n\n${filler}${handbookAnswer}\n\n${filler}汇报结束。`
    const fallback = vi.spyOn(f.agent, 'tryGenerateEphemeral').mockResolvedValue({ kind: 'text', text: handbookAnswer })
    try {
      f.providerEvents.onFinalTranscript!('large-report', handbookQuestion)
      f.claim(0, 1)
      f.reply(1, reply)
      f.end(1)
      await settle()
      expect(fallback).toHaveBeenCalledOnce()
      const prompt = fallback.mock.lastCall?.[0].prompt ?? ''
      expect(prompt.length).toBeLessThanOrEqual(8000)
      expect(prompt).toContain(handbookQuestion)
      expect(prompt).toContain(handbookAnswer)
      expect(f.speak).toHaveBeenCalledExactlyOnceWith(handbookAnswer, expect.any(String))
    } finally {
      await f.call.close()
    }
  })

  it.each(['周末值班去杜鹃厅。', '[2,2]', '[999]', '[1,2,3,4]', '["2"]'])('reports a text-only reply for invalid selection %s', async (text) => {
    const f = await fixture()
    vi.spyOn(f.agent, 'tryGenerateEphemeral').mockResolvedValue({ kind: 'text', text })
    try {
      f.providerEvents.onFinalTranscript!('ungrounded', handbookQuestion)
      f.claim(0, 1)
      f.reply(1, `${handbookDetails}\n\n${handbookAnswer}`)
      f.end(1)
      await settle()
      expect(f.speak).not.toHaveBeenCalled()
      expect(f.ui).toContainEqual({ type: 'reply-text-only' })
    } finally {
      await f.call.close()
    }
  })

  it('drops a late oral selection after playback is cancelled', async () => {
    const f = await fixture()
    const resolution = Promise.withResolvers<Awaited<ReturnType<Agent['tryGenerateEphemeral']>>>()
    const fallback = vi.spyOn(f.agent, 'tryGenerateEphemeral').mockReturnValue(resolution.promise)
    try {
      f.providerEvents.onFinalTranscript!('delayed', handbookQuestion)
      f.claim(0, 1)
      f.reply(1, `${handbookDetails}\n\n${handbookAnswer}`)
      f.end(1)
      await settle()
      expect(fallback).toHaveBeenCalledOnce()
      await f.call.cancelSpeech()
      expect(fallback.mock.lastCall?.[0].signal.aborted).toBe(true)
      resolution.resolve({ kind: 'text', text: handbookAnswer })
      await settle()
      expect(f.speak).not.toHaveBeenCalled()
    } finally {
      await f.call.close()
    }
  })

  it('submits one complete message when speech resumes after the first final segment', async () => {
    vi.useFakeTimers()
    const f = await fixture(false, true, { turnSettleMs: 300 })
    try {
      f.providerEvents.onSpeechStopped?.('segment-a')
      f.providerEvents.onFinalTranscript?.('segment-a', '帮我查一下，')
      await vi.advanceTimersByTimeAsync(200)
      expect(f.followup).not.toHaveBeenCalled()
      f.providerEvents.onEvent({ type: 'user.speech.started' })
      await vi.advanceTimersByTimeAsync(400)
      expect(f.followup).not.toHaveBeenCalled()
      f.providerEvents.onSpeechStopped?.('segment-b')
      f.providerEvents.onFinalTranscript?.('segment-b', '这个项目的版本。')
      f.providerEvents.onFinalTranscript?.('segment-b', '这个项目的版本。')
      await vi.advanceTimersByTimeAsync(300)
      expect(f.followup).toHaveBeenCalledTimes(1)
      expect(f.followup.mock.calls[0]?.[0].content).toEqual([{ type: 'text', text: '帮我查一下，这个项目的版本。' }])
      expect(f.ui.filter(event => event.type === 'transcript' && event.transcript?.role === 'user' && event.transcript.final)).toHaveLength(1)
    } finally {
      await f.call.close()
      vi.useRealTimers()
    }
  })

  it('discards buffered recognition when the call closes', async () => {
    vi.useFakeTimers()
    const f = await fixture(false, true, { turnSettleMs: 300 })
    try {
      f.providerEvents.onFinalTranscript?.('closing-segment', '还没有说完')
      await f.call.close()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(f.followup).not.toHaveBeenCalled()
    } finally {
      await f.call.close()
      vi.useRealTimers()
    }
  })

  it('waits for the active segment when the previous final arrives late', async () => {
    vi.useFakeTimers()
    const f = await fixture(false, true, { turnSettleMs: 300 })
    try {
      f.providerEvents.onEvent({ type: 'user.speech.started', itemId: 'a' })
      f.providerEvents.onSpeechStopped?.('a')
      f.providerEvents.onEvent({ type: 'user.speech.started', itemId: 'b' })
      f.providerEvents.onFinalTranscript?.('a', '我想查一下，')
      await vi.advanceTimersByTimeAsync(750)
      expect(f.followup).not.toHaveBeenCalled()
      f.providerEvents.onFinalTranscript?.('b', '项目文档。')
      await vi.advanceTimersByTimeAsync(300)
      expect(f.followup).toHaveBeenCalledTimes(1)
      expect(f.followup.mock.calls[0]?.[0].content).toEqual([{ type: 'text', text: '我想查一下，项目文档。' }])
    } finally {
      await f.call.close()
      vi.useRealTimers()
    }
  })

  it('uses complete recognition for an early Omni handoff', async () => {
    vi.useFakeTimers()
    const f = await fixture(false, false, { turnSettleMs: 300 })
    try {
      f.providerEvents.onEvent({ type: 'delegation.created', item: {
        type: 'delegation', target: 'client', id: 'early', content: [{ type: 'input_text', text: '查一下版本' }],
      } })
      expect(f.followup).not.toHaveBeenCalled()
      f.providerEvents.onFinalTranscript?.('first', '请查一下，')
      f.providerEvents.onFinalTranscript?.('last', '阿里云语音模型的版本。')
      await vi.advanceTimersByTimeAsync(300)
      expect(f.followup).toHaveBeenCalledTimes(1)
      const handoff = f.followup.mock.calls[0]?.[0].content[0]
      expect(handoff?.type === 'text' ? handoff.text : '').toContain('阿里云语音模型的版本。')
    } finally {
      await f.call.close()
      vi.useRealTimers()
    }
  })

  it('does not repeat a tool-only handoff or dispatch its late final as a new utterance', async () => {
    vi.useFakeTimers()
    const f = await fixture(false, false, { turnSettleMs: 300 })
    const delegate = (id: string) => {
      f.providerEvents.onEvent({ type: 'delegation.created', item: {
        type: 'delegation', target: 'client', id, content: [{ type: 'input_text', text: '查一下这个项目的版本' }],
      } })
    }
    try {
      f.providerEvents.onEvent({ type: 'user.speech.started', itemId: 'old' })
      f.providerEvents.onSpeechStopped?.('old')
      delegate('original')
      await vi.advanceTimersByTimeAsync(300)
      expect(f.followup).toHaveBeenCalledTimes(1)
      delegate('provider-repeat')
      await vi.advanceTimersByTimeAsync(300)
      expect(f.followup).toHaveBeenCalledTimes(1)
      f.providerEvents.onEvent({ type: 'user.speech.started', itemId: 'next' })
      f.providerEvents.onFinalTranscript?.('old', '查一下这个项目的版本')
      await vi.advanceTimersByTimeAsync(3_000)
      expect(f.followup).toHaveBeenCalledTimes(1)
    } finally {
      await f.call.close()
      vi.useRealTimers()
    }
  })

  it('can report an old Omni task but cannot grant its speech after cancellation', async () => {
    const f = await fixture(false, false)
    try {
      f.providerEvents.onFinalTranscript?.('requested', '查一下项目版本')
      f.claim(0, 1)
      await f.call.cancelSpeech()
      f.reply(1, '查到了，是第 12 版。')
      f.end(1)
      await settle()
      expect(f.send).toHaveBeenCalledWith(expect.objectContaining({ channel: 'commentary' }))
      expect(f.send).not.toHaveBeenCalledWith(expect.objectContaining({ channel: 'speakable' }))
    } finally {
      await f.call.close()
    }
  })

  it('deduplicates recognition and speaks only the claimed completed session reply', async () => {
    const f = await fixture()
    try {
      f.providerEvents.onFinalTranscript!('a', 'hello')
      f.providerEvents.onFinalTranscript!('a', 'hello')
      expect(f.followup).toHaveBeenCalledTimes(1)
      const firstBlock = f.followup.mock.calls[0]?.[0].content[0]
      expect(firstBlock?.type === 'text' ? firstBlock.text : '').toBe('hello')
      expect(f.followup.mock.calls[0]?.[0].source).toEqual({
        kind: 'user', form: 'voice-final', callToken: f.call.callToken, transcriptId: 'a',
      })
      f.ctx.emit('agent/inbox/claimed', { agent: f.agent, message: createUserMessage({ content: [], source: { kind: 'user' } }), turn: 3 })
      f.reply(3, 'unclaimed'); f.end(3)
      f.claim(0, 4); f.reply(5, 'other turn'); f.reply(4, 'actual'); f.end(4)
      await settle()
      expect(f.speak).toHaveBeenCalledTimes(1)
      expect(f.speak.mock.calls[0]?.[0]).toBe('actual')
      expect(f.ui).toContainEqual({ type: 'transcript', transcript: { role: 'user', text: 'hello', turn: 1, final: true } })
      expect(f.ui).toContainEqual({ type: 'transcript', transcript: { role: 'assistant', text: 'actual', turn: 1, final: true } })
    } finally { await f.call.close() }
  })

  it('speaks one shared reply for same-session voice inputs and skips failed and empty turns', async () => {
    const f = await fixture()
    try {
      f.providerEvents.onFinalTranscript!('a', 'first'); f.providerEvents.onFinalTranscript!('b', 'second')
      f.claim(0, 1); f.claim(1, 1); f.reply(1, 'shared'); f.end(1)
      await settle()
      expect(f.speak).toHaveBeenCalledTimes(1)
      expect(f.speak.mock.calls[0]?.[0]).toBe('shared')
      f.providerEvents.onFinalTranscript!('c', 'third'); f.claim(2, 2); f.reply(2, 'partial'); f.end(2, 'interrupted')
      f.providerEvents.onFinalTranscript!('d', 'fourth'); f.claim(3, 3); f.end(3)
      await settle(); expect(f.speak).toHaveBeenCalledTimes(1)
    } finally { await f.call.close() }
  })

  it('blocks late results and audio after cancellation and hangup', async () => {
    const f = await fixture()
    const socket = Object.assign(new Duplex({ read() {}, write(_c, _e, cb) { cb() } }), {
      send: vi.fn<(data: Buffer | string) => void>(),
    })
    await f.call.attachAudio!(socket)
    f.providerEvents.onFinalTranscript!('a', 'hello'); f.claim(0, 1); f.reply(1, 'reply'); f.end(1)
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'clear-audio', acceptNewAudioImmediately: true }))
    await settle()
    const id = f.speak.mock.calls[0]?.[1]
    f.providerEvents.onAudio!(Buffer.from([1, 2]), id)
    await f.call.cancelSpeech()
    f.providerEvents.onAudio!(Buffer.from([3, 4]), id)
    expect(socket.send.mock.calls.filter(([x]) => Buffer.isBuffer(x))).toHaveLength(1)
    f.providerEvents.onFinalTranscript!('b', 'next'); f.claim(1, 2)
    await f.call.close()
    f.reply(2, 'late'); f.end(2); await settle()
    expect(f.speak).toHaveBeenCalledTimes(1)
  })

  it('keeps the current spoken answer when an interrupted earlier request ends late', async () => {
    const f = await fixture()
    try {
      f.providerEvents.onFinalTranscript!('earlier', '前一个问题')
      f.claim(0, 1)
      f.providerEvents.onEvent({ type: 'user.speech.started', itemId: 'later' })
      f.providerEvents.onFinalTranscript!('later', '现在这个问题')
      f.claim(1, 2)
      f.reply(2, '这是现在的回答。')
      f.end(2)
      await settle()
      expect(f.speak).toHaveBeenCalledOnce()
      f.cancelSpeech.mockClear()
      f.end(1, 'aborted')
      await settle()
      expect(f.cancelSpeech).not.toHaveBeenCalled()
    } finally {
      await f.call.close()
    }
  })

  it('reports a failed explicit cancellation while letting the next queued cancellation run', async () => {
    const f = await fixture()
    try {
      f.cancelSpeech.mockRejectedValueOnce(new Error('failed to cancel'))
      await expect(f.call.cancelSpeech()).rejects.toThrow('failed to cancel')
      await expect(f.call.cancelSpeech()).resolves.toBeUndefined()
      expect(f.cancelSpeech).toHaveBeenCalledTimes(2)
    } finally {
      await f.call.close()
    }
  })

  it('does not speak commentary preceding a tool call or a reply after barge-in', async () => {
    const f = await fixture()
    try {
      f.providerEvents.onFinalTranscript!('a', 'question'); f.claim(0, 1); f.reply(1, 'checking', 1)
      f.ctx.emit('session/event', f.session, { type: 'assistant/message', seq: SessionSeq(2), time: 2, surfaceOp: 'append', data: { turn: 1, step: 1, stream: [],
        message: createAssistantMessage({ content: [{ type: 'tool-call', id: ToolCallId('tool'), name: 'lookup', arguments: '{}' }], source: { provider: 'fake', model: 'fake' } }),
      } })
      f.end(1)
      f.providerEvents.onFinalTranscript!('b', 'another'); f.claim(1, 2)
      f.providerEvents.onEvent({ type: 'user.speech.started' })
      f.reply(2, 'late'); f.end(2)
      await settle(); expect(f.speak).not.toHaveBeenCalled()
    } finally { await f.call.close() }
  })

  it('ignores discarded messages, failed turns, and provider-generated content', async () => {
    const f = await fixture()
    try {
      f.providerEvents.onEvent({ type: 'delegation.created', item: { type: 'delegation', target: 'client', id: 'fake', content: [{ type: 'input_text', text: 'fake' }] } })
      f.providerEvents.onEvent({ type: 'turn.done', turn: { role: 'assistant', transcript: 'fake' } })
      expect(f.followup).not.toHaveBeenCalled()
      f.providerEvents.onFinalTranscript!('a', 'question')
      f.ctx.emit('agent/inbox/discarded', { agent: f.agent, message: f.followup.mock.calls[0]![0] })
      f.claim(0, 1); f.reply(1, 'discarded'); f.end(1)
      f.providerEvents.onFinalTranscript!('b', 'next'); f.claim(1, 2); f.reply(2, 'failed'); f.end(2, 'error')
      await settle(); expect(f.speak).not.toHaveBeenCalled()
    } finally { await f.call.close() }
  })

  it('ignores another session and an answer completed after explicit cancellation', async () => {
    const f = await fixture()
    try {
      f.providerEvents.onFinalTranscript!('a', 'question'); f.claim(0, 7)
      f.ctx.emit('session/event', Session.create(SessionId('other')), { type: 'assistant/message', seq: SessionSeq(1), time: 1, surfaceOp: 'append', data: { turn: 7, step: 1, stream: [],
        message: createAssistantMessage({ content: [{ type: 'text', text: 'wrong session' }], source: { provider: 'fake', model: 'fake' } }),
      } })
      await f.call.cancelSpeech(); f.reply(7, 'too late'); f.end(7)
      await settle(); expect(f.speak).not.toHaveBeenCalled()
    } finally { await f.call.close() }
  })

  it('does not speak a reply from a turn that also claimed a text input', async () => {
    const f = await fixture()
    try {
      f.providerEvents.onFinalTranscript!('a', 'voice question')
      f.providerEvents.onFinalTranscript!('b', 'another voice sentence')
      f.claim(0, 7); f.claim(1, 7)
      f.ctx.emit('agent/inbox/claimed', { agent: f.agent, message: createUserMessage({ content: [], source: { kind: 'user' } }), turn: 7 })
      f.reply(7, 'combined reply'); f.end(7)
      await settle()
      expect(f.speak).not.toHaveBeenCalled()
    } finally { await f.call.close() }
  })

  it('does not speak a multi-sentence response after interruption', async () => {
    const f = await fixture()
    try {
      f.providerEvents.onFinalTranscript!('a', 'first'); f.providerEvents.onFinalTranscript!('b', 'second')
      f.claim(0, 1); f.claim(1, 1); f.reply(1, 'answer')
      await f.call.cancelSpeech(); f.end(1); await settle()
      expect(f.speak).not.toHaveBeenCalled()
    } finally { await f.call.close() }
  })

  it('keeps the legacy clear frame for the Omni path', async () => {
    const f = await fixture(false, false)
    const socket = Object.assign(new Duplex({ read() {}, write(_c, _e, cb) { cb() } }), {
      send: vi.fn<(data: Buffer | string) => void>(),
    })
    try {
      await f.call.attachAudio!(socket)
      f.providerEvents.onEvent({ type: 'user.speech.started' })
      expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'clear-audio' }))
    } finally { await f.call.close() }
  })

  it('tracks earlier claims, deduplicates repeated claims and excludes another agent', async () => {
    const f = await fixture()
    try {
      f.ctx.emit('agent/inbox/claimed', { agent: f.agent, message: createUserMessage({ content: [], source: { kind: 'user' } }), turn: 8 })
      f.providerEvents.onFinalTranscript!('a', 'voice'); f.claim(0, 8); f.reply(8, 'mixed'); f.end(8)
      f.providerEvents.onFinalTranscript!('b', 'voice again'); f.claim(1, 9); f.claim(1, 9)
      f.ctx.emit('agent/inbox/claimed', { agent: createTestAgent('other-agent').agent, message: createUserMessage({ content: [], source: { kind: 'user' } }), turn: 9 })
      f.reply(9, 'owned reply'); f.end(9)
      await settle()
      expect(f.speak).toHaveBeenCalledTimes(1)
      expect(f.speak.mock.calls[0]?.[0]).toBe('owned reply')
    } finally { await f.call.close() }
  })

  it('does not attribute a turn that was already open when the call started', async () => {
    const f = await fixture(true)
    try {
      f.providerEvents.onFinalTranscript!('a', 'voice'); f.claim(0, 7); f.reply(7, 'possibly mixed'); f.end(7)
      await settle(); expect(f.speak).not.toHaveBeenCalled()
    } finally { await f.call.close() }
  })

  it('speaks a completed answer once and returns to listening when playback drains', async () => {
    const f = await fixture(false, true, { streaming: true })
    const attemptId = LlmAttemptId('attempt-stream-1')
    try {
      f.providerEvents.onEvent({ type: 'session.started', session: { id: 'call' } })
      f.providerEvents.onFinalTranscript!('u1', '请分句播报')
      f.claim(0, 1)
      f.ctx.emit('agent/assistant-stream', { agent: f.agent, frame: { type: 'start', attemptId, revision: 1, turn: 1, step: 1 } })
      f.ctx.emit('agent/assistant-stream', {
        agent: f.agent,
        frame: { type: 'chunk', attemptId, revision: 1, index: 0, time: 1, chunk: { type: 'reasoning-delta', index: 0, text: '先思考一下。' } },
      })
      f.ctx.emit('agent/assistant-stream', {
        agent: f.agent,
        frame: { type: 'chunk', attemptId, revision: 1, index: 1, time: 2, chunk: { type: 'text-delta', index: 1, text: '第一句已经准备好了。剩下的尾巴' } },
      })
      await settle()
      expect(f.speak).not.toHaveBeenCalled()
      expect(f.speakSegment).not.toHaveBeenCalled()

      f.reply(1, '第一句已经准备好了。剩下的尾巴', 2)
      f.end(1, 'completed')
      await settle()
      expect(f.speak).toHaveBeenCalledOnce()
      const [spoken, responseId] = f.speak.mock.calls[0]!
      expect(spoken).toBe('第一句已经准备好了。剩下的尾巴')
      expect(f.ui).toContainEqual({ type: 'phase', phase: 'speaking' })
      f.providerEvents.onAudio!(Buffer.alloc(24), responseId)
      f.providerEvents.onSpeechFinished!(responseId)
      expect(f.ui.at(-1)).toEqual({ type: 'phase', phase: 'listening' })
    } finally {
      await f.call.close()
    }
  })

  it('keeps the tool preamble out of speech from the start', async () => {
    const f = await fixture(false, true, { streaming: true })
    const attemptId = LlmAttemptId('attempt-tool-1')
    try {
      f.providerEvents.onFinalTranscript!('u1', '今天的天气怎么样')
      f.claim(0, 1)
      await settle()
      f.cancelSpeech.mockClear()

      f.ctx.emit('agent/assistant-stream', { agent: f.agent, frame: { type: 'start', attemptId, revision: 1, turn: 1, step: 1 } })
      f.ctx.emit('agent/assistant-stream', {
        agent: f.agent,
        frame: { type: 'chunk', attemptId, revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: '我先帮你查一下。' } },
      })
      await settle()
      expect(f.speak).not.toHaveBeenCalled()
      expect(f.speakSegment).not.toHaveBeenCalled()

      f.ctx.emit('agent/assistant-stream', {
        agent: f.agent,
        frame: { type: 'chunk', attemptId, revision: 1, index: 1, time: 2, chunk: { type: 'block-start', index: 1, blockType: 'tool-call' } },
      })
      await settle()
      expect(f.cancelSpeech).not.toHaveBeenCalled()
      expect(f.speak).not.toHaveBeenCalled()
      expect(f.speakSegment).not.toHaveBeenCalled()
      expect(f.ui).toContainEqual({ type: 'phase', phase: 'working' })
    } finally {
      await f.call.close()
    }
  })

  it('immediately cancels speech and clears audio on aborted turn/end in both sessionOwned and non-sessionOwned modes without fanout', async () => {
    const owned = await fixture(false, true, { streaming: true })
    const ownedSocket = Object.assign(new Duplex({ read() {}, write(_c, _e, cb) { cb() } }), {
      send: vi.fn<(data: Buffer | string) => void>(),
    })
    await owned.call.attachAudio!(ownedSocket)
    try {
      owned.providerEvents.onFinalTranscript!('u1', '开始回答')
      owned.claim(0, 1)
      await settle()
      owned.cancelSpeech.mockClear()
      ownedSocket.send.mockClear()

      owned.end(1, 'aborted')
      await settle()
      expect(owned.cancelSpeech).toHaveBeenCalledTimes(1)
      expect(ownedSocket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'clear-audio', acceptNewAudioImmediately: true }))
    } finally {
      await owned.call.close()
    }

    const omni = await fixture(false, false)
    const omniSocket = Object.assign(new Duplex({ read() {}, write(_c, _e, cb) { cb() } }), {
      send: vi.fn<(data: Buffer | string) => void>(),
    })
    await omni.call.attachAudio!(omniSocket)
    try {
      omni.providerEvents.onEvent({
        type: 'delegation.created',
        item: { type: 'delegation', target: 'client', id: 'del-1', content: [{ type: 'input_text', text: 'check repo status' }] },
      })
      omni.claim(0, 2)
      omni.reply(2, 'partial half-written answer', 1)
      await settle()
      omni.send.mockClear()
      omni.cancelSpeech.mockClear()
      omniSocket.send.mockClear()

      omni.end(2, 'aborted')
      await settle()
      expect(omni.cancelSpeech).toHaveBeenCalledTimes(1)
      expect(omniSocket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'clear-audio' }))
      const spokenAppends = omni.send.mock.calls.filter(([msg]) =>
        JSON.stringify(msg).includes('partial half-written answer'),
      )
      expect(spokenAppends).toHaveLength(0)
    } finally {
      await omni.call.close()
    }
  })

  it('suppresses TTS output when avenloCompanion is silent while still publishing transcript', async () => {
    const hostCtx = new Context()
    const companionKey: string = 'avenloCompanion'
    hostCtx.provide(companionKey, {
      snapshot: () => ({ silent: true, proactivity: 0 }),
      silent: () => true,
      proactivity: () => 0,
    })
    const f = await fixture(false, true, { streaming: true, hostCtx })
    try {
      f.providerEvents.onFinalTranscript!('u1', '安静模式测试')
      f.claim(0, 1)
      f.reply(1, '只展示文字不发声。', 1)
      f.end(1, 'completed')
      await settle()
      expect(f.speak).not.toHaveBeenCalled()
      expect(f.speakSegment).not.toHaveBeenCalled()
      expect(f.ui).toContainEqual({ type: 'transcript', transcript: { role: 'assistant', text: '只展示文字不发声。', turn: 1, final: true } })
    } finally {
      await f.call.close()
    }
  })

  it('keeps a user-initiated call speaking when only proactivity is zero', async () => {
    const hostCtx = new Context()
    hostCtx.provide('avenloCompanion', {
      snapshot: () => ({ silent: false, proactivity: 0 }),
      silent: () => false,
      proactivity: () => 0,
    })
    const f = await fixture(false, true, { streaming: true, hostCtx })
    const attemptId = LlmAttemptId('attempt-proactivity-zero')
    try {
      f.providerEvents.onEvent({ type: 'session.started', session: { id: 'call' } })
      f.providerEvents.onFinalTranscript!('u1', '主动程度为零时仍然通话')
      f.claim(0, 1)
      f.ctx.emit('agent/assistant-stream', { agent: f.agent, frame: { type: 'start', attemptId, revision: 1, turn: 1, step: 1 } })
      f.ctx.emit('agent/assistant-stream', {
        agent: f.agent,
        frame: { type: 'chunk', attemptId, revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: '用户拨打的通话仍然播报。' } },
      })
      f.reply(1, '用户拨打的通话仍然播报。')
      f.end(1)
      await settle()
      expect(f.speak).toHaveBeenCalledOnce()
      expect(f.speak.mock.calls[0]?.[0]).toBe('用户拨打的通话仍然播报。')
    } finally {
      await f.call.close()
    }
  })

  it('emits working phase when final transcript reaches session agent and returns to listening if silent or empty', async () => {
    let silent = false
    const hostCtx = new Context()
    const companionKey: string = 'avenloCompanion'
    hostCtx.provide(companionKey, {
      snapshot: () => ({ silent, proactivity: 50 }),
      silent: () => silent,
      proactivity: () => 50,
    })
    const f = await fixture(false, true, { streaming: true, hostCtx })
    try {
      f.providerEvents.onEvent({ type: 'session.started', session: { id: 'call' } })
      f.providerEvents.onFinalTranscript!('u1', '运行一下测试')
      expect(f.ui).toContainEqual({ type: 'phase', phase: 'working' })

      f.claim(0, 1)
      f.end(1, 'completed')
      await settle()
      expect(f.ui.at(-1)).toEqual({ type: 'phase', phase: 'listening' })

      silent = true
      f.providerEvents.onFinalTranscript!('u2', '静默回答测试')
      expect(f.ui.at(-1)).toEqual({ type: 'phase', phase: 'working' })
      f.claim(1, 2)
      f.reply(2, '只在页面显示文字。', 2)
      f.end(2, 'completed')
      await settle()
      expect(f.speak).not.toHaveBeenCalled()
      expect(f.ui.at(-1)).toEqual({ type: 'phase', phase: 'listening' })
    } finally {
      await f.call.close()
    }
  })

  it('suppresses Omni audio forwarding and active fanout while projecting silent state when avenloCompanion is silent', async () => {
    let silent = false
    const hostCtx = new Context()
    const companionKey: string = 'avenloCompanion'
    hostCtx.provide(companionKey, {
      snapshot: () => ({ silent, proactivity: 50 }),
      silent: () => silent,
      proactivity: () => 50,
    })
    const f = await fixture(false, false, { hostCtx })
    const socket = Object.assign(
      new Duplex({ read() {}, write(_c, _e, cb) { cb() } }),
      { send: vi.fn<(data: Buffer | string) => void>() },
    )
    await f.call.attachAudio!(socket)
    try {
      f.providerEvents.onEvent({ type: 'session.started', session: { id: 'call' } })
      f.providerEvents.onEvent({
        type: 'delegation.created',
        item: {
          type: 'delegation',
          target: 'client',
          id: 'del-allowed',
          content: [{ type: 'input_text', text: 'check build' }],
        },
      })
      f.claim(0, 1)
      f.reply(1, 'Build succeeded.', 1)
      f.end(1, 'completed')
      await settle()

      f.providerEvents.onAudio!(Buffer.from([1, 2, 3, 4]))
      expect(socket.send.mock.calls.filter(([frame]) => Buffer.isBuffer(frame))).toHaveLength(1)

      silent = true
      f.providerEvents.onAudio!(Buffer.from([5, 6, 7, 8]))
      await settle()
      expect(socket.send.mock.calls.filter(([frame]) => Buffer.isBuffer(frame))).toHaveLength(1)
      expect(f.ui).toContainEqual({ type: 'silent', silent: true })

      f.send.mockClear()
      f.providerEvents.onEvent({
        type: 'delegation.created',
        item: {
          type: 'delegation',
          target: 'client',
          id: 'del-silent',
          content: [{ type: 'input_text', text: 'check repo' }],
        },
      })
      f.claim(1, 2)
      f.reply(2, 'Completed silently.', 2)
      f.end(2, 'completed')
      await settle()
      expect(f.send).not.toHaveBeenCalled()
    } finally {
      await f.call.close()
    }
  })

  it('switches immediately back to listening on client playback-drained receipt while keeping timer fallback', async () => {
    vi.useFakeTimers()
    const f = await fixture(false, true, { streaming: true })
    const socket = Object.assign(
      new Duplex({ read() {}, write(_c, _e, cb) { cb() } }),
      { send: vi.fn<(data: Buffer | string) => void>() },
    )
    await f.call.attachAudio?.(socket)
    try {
      f.providerEvents.onEvent({ type: 'session.started', session: { id: 'call' } })
      f.providerEvents.onFinalTranscript?.('u-drain-1', '播报一段五秒音频')
      f.claim(0, 1)
      f.reply(1, '这是一段需要约五秒排空缓冲的语音回复。', 1)
      f.end(1, 'completed')
      await settle()

      const responseId = f.speak.mock.calls[0]?.[1]
      if (!responseId) throw new Error('expected responseId')
      // 240_000 bytes / 48 = 5_000ms estimated drain duration.
      f.providerEvents.onAudio?.(Buffer.alloc(240_000, 1), responseId)
      f.providerEvents.onSpeechFinished?.(responseId)
      expect(f.ui.at(-1)).toEqual({ type: 'phase', phase: 'speaking' })

      // Stale/mismatched responseId must NOT prematurely end speaking.
      socket.emit('message', JSON.stringify({ type: 'playback-drained', responseId: 'stale-response-id' }), false)
      expect(f.ui.at(-1)).toEqual({ type: 'phase', phase: 'speaking' })

      // Matching client playback-drained immediately clears speechDrainTimer and restores listening!
      socket.emit('message', Buffer.from(JSON.stringify({ type: 'playback-drained', responseId })), false)
      expect(f.ui.at(-1)).toEqual({ type: 'phase', phase: 'listening' })

      // Fallback safety timer still transitions to listening when no client receipt arrives.
      f.providerEvents.onFinalTranscript?.('u-drain-2', '第二轮无客户端回执')
      f.claim(1, 2)
      f.reply(2, '第二轮走服务端安全上限计时器兜底。', 2)
      f.end(2, 'completed')
      await settle()
      const secondId = f.speak.mock.calls[1]?.[1]
      if (!secondId) throw new Error('expected second responseId')
      f.providerEvents.onAudio?.(Buffer.alloc(48_000, 1), secondId)
      f.providerEvents.onSpeechFinished?.(secondId)
      expect(f.ui.at(-1)).toEqual({ type: 'phase', phase: 'speaking' })
      await vi.advanceTimersByTimeAsync(1_050)
      expect(f.ui.at(-1)).toEqual({ type: 'phase', phase: 'listening' })
    } finally {
      await f.call.close()
      vi.useRealTimers()
    }
  })
})

describe('voice goal prompt admission', () => {
  function startAliyunVoiceFixture(
    ctx: Context,
    sessionId: string,
    agent: Agent,
    sessionOwned: boolean,
  ) {
    let providerEvents: VoiceProviderEvents | undefined
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, events) => {
        providerEvents = events
        return {
          kind: 'aliyun',
          callId: 'goal-call',
          transport: 'aliyun-websocket',
          sessionOwned,
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(
      id => (id === sessionId ? agent : undefined),
      { aliyun: provider, ctx },
    )
    return {
      registry,
      getEvents: (): VoiceProviderEvents => {
        if (providerEvents === undefined) throw new Error('expected provider events')
        return providerEvents
      },
    }
  }

  it('opens direct host prompt admission for voice-final turns and allows create_goal', async () => {
    const ctx = new Context()
    const sessionId = 'voice-goal-allow'
    const createCallId = ToolCallId('voice-create-goal')
    let agent: Agent | undefined
    let step = 0
    let observedDirectAdmission: boolean | undefined
    let observedWebAdmission: boolean | undefined

    class VoiceGoalAdapter extends LlmAdapter {
      override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        const currentStep = step++
        if (currentStep === 0) {
          const currentAgent = agent
          if (currentAgent === undefined) throw new Error('expected live agent')
          const events = currentAgent.session.snapshotEvents()
          const turnStart = events.find(event => event.type === 'turn/start')
          const userEvent = events.find(event =>
            event.type === 'user/message'
            && event.data.source.kind === 'user'
            && 'form' in event.data.source
            && event.data.source.form === 'voice-final')
          if (turnStart === undefined || userEvent?.type !== 'user/message') {
            throw new Error('expected voice-final user/message event')
          }
          observedDirectAdmission = ctx.goals.hasDirectPromptAdmission(
            currentAgent,
            userEvent.data.id,
            turnStart.seq,
            null,
          )
          observedWebAdmission = ctx.goals.hasWebPromptAdmission(
            currentAgent,
            userEvent.data.id,
            turnStart.seq,
            null,
          )
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: createCallId,
              name: 'create_goal',
              arguments: JSON.stringify({ objective: 'voice goal objective' }),
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'goal created' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'goal created' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(GoalService)
      await ctx.plugin(goalDriver)
      await ctx.plugin(toolGoal)
      await ctx.plugin(AgentLoop, { agents: [] })
      ctx.llm.registerAdapter(['voice-goal-allow'], new VoiceGoalAdapter())
      agent = await ctx.agentLoop.create(SessionId(sessionId), {
        provider: 'voice-goal-allow',
        model: 'voice-goal-allow',
      })
      const voice = startAliyunVoiceFixture(ctx, sessionId, agent, true)
      const call = await voice.registry.start({ sessionId })
      try {
        const events = voice.getEvents()
        if (events.onFinalTranscript === undefined) throw new Error('expected onFinalTranscript')
        events.onFinalTranscript('tx-goal-1', '创建一个目标')

        const liveAgent = agent
        await vi.waitFor(() => {
          const result = liveAgent.session.snapshotEvents().find(
            event => event.type === 'tool/result' && event.data.message.toolCallId === createCallId,
          )
          expect(result).toBeDefined()
        })
        await agent.whenIdle()

        expect(observedDirectAdmission).toBe(true)
        expect(observedWebAdmission).toBe(false)
        expect(ctx.goals.get(agent)?.objective).toBe('voice goal objective')
        const sessionEvents = agent.session.snapshotEvents()
        const userSources = sessionEvents.flatMap(event => event.type === 'user/message' && event.data.source.kind === 'user'
          ? [event.data.source]
          : [])
        expect(userSources).toEqual([{
          kind: 'user',
          form: 'voice-final',
          callToken: call.callToken,
          transcriptId: 'tx-goal-1',
        }])
        expect(sessionEvents.some(event => event.type === 'command/run' && event.data.name === LIVE_HEAR_COMMAND))
          .toBe(false)
        const toolResult = sessionEvents.find(
          event => event.type === 'tool/result' && event.data.message.toolCallId === createCallId,
        )
        expect(toolResult?.type === 'tool/result' && toolResult.data.message.isError).toBe(false)
        expect(ctx.goals.get(agent)?.phase).toBe('active')
      } finally {
        await call.close()
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('denies Goal admission and rejects create_goal for dispatchDelegation (avenlo-voice)', async () => {
    const ctx = new Context()
    const sessionId = 'voice-delegation-deny'
    const createCallId = ToolCallId('delegation-create-goal')
    let agent: Agent | undefined
    let step = 0
    let observedDirectAdmission: boolean | undefined
    let observedWebAdmission: boolean | undefined

    class VoiceDelegationAdapter extends LlmAdapter {
      override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        const currentStep = step++
        if (currentStep === 0) {
          const currentAgent = agent
          if (currentAgent === undefined) throw new Error('expected live agent')
          const events = currentAgent.session.snapshotEvents()
          const turnStart = events.find(event => event.type === 'turn/start')
          const userEvent = events.find(event => event.type === 'user/message')
          if (turnStart === undefined || userEvent?.type !== 'user/message') {
            throw new Error('expected delegation user/message event')
          }
          observedDirectAdmission = ctx.goals.hasDirectPromptAdmission(
            currentAgent,
            userEvent.data.id,
            turnStart.seq,
            null,
          )
          observedWebAdmission = ctx.goals.hasWebPromptAdmission(
            currentAgent,
            userEvent.data.id,
            turnStart.seq,
            null,
          )
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: createCallId,
              name: 'create_goal',
              arguments: JSON.stringify({ objective: 'untrusted delegation goal' }),
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'denied' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'denied' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(GoalService)
      await ctx.plugin(goalDriver)
      await ctx.plugin(toolGoal)
      await ctx.plugin(AgentLoop, { agents: [] })
      ctx.llm.registerAdapter(['voice-delegation-deny'], new VoiceDelegationAdapter())
      agent = await ctx.agentLoop.create(SessionId(sessionId), {
        provider: 'voice-delegation-deny',
        model: 'voice-delegation-deny',
      })
      const voice = startAliyunVoiceFixture(ctx, sessionId, agent, false)
      const call = await voice.registry.start({ sessionId })
      try {
        voice.getEvents().onEvent({
          type: 'delegation.created',
          item: {
            type: 'delegation',
            target: 'client',
            id: 'del-goal-1',
            content: [{ type: 'input_text', text: '帮我建一个目标' }],
          },
        })

        const liveAgent = agent
        await vi.waitFor(() => {
          const result = liveAgent.session.snapshotEvents().find(
            event => event.type === 'tool/result' && event.data.message.toolCallId === createCallId,
          )
          expect(result).toBeDefined()
        })
        await agent.whenIdle()

        expect(observedDirectAdmission).toBe(false)
        expect(observedWebAdmission).toBe(false)
        const sessionEvents = agent.session.snapshotEvents()
        const userEvent = sessionEvents.find(event => event.type === 'user/message')
        expect(userEvent?.type === 'user/message' ? userEvent.data.source : undefined).toEqual({
          kind: 'avenlo-voice',
        })
        const toolResult = sessionEvents.find(
          event => event.type === 'tool/result' && event.data.message.toolCallId === createCallId,
        )
        expect(toolResult?.type === 'tool/result' && toolResult.data.message.isError).toBe(true)
        expect(ctx.goals.get(agent)).toBeUndefined()
      } finally {
        await call.close()
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('revokes staged voice prompt admission when enqueue throws', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    ctx.sessionProjections.register(turnBoundaryProjectionDefinition)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(GoalService)
    const sessionId = 'voice-enqueue-fail'
    const built = createTestAgent(sessionId)
    const session = ctx.sessions.create(SessionId(sessionId))
    let status: AgentStatus = 'idle'
    const agent: Agent = {
      ...built.agent,
      session,
      ctx,
      get status() { return status },
    }
    const detachAgent = ctx.agents.enter(agent, undefined)

    try {
      const stageCalls: UserMessage[] = []
      const commitSpy = vi.fn()
      const revokeSpy = vi.fn()
      const originalOpen = ctx.goals.openHostPromptAdmission.bind(ctx.goals)
      const openSpy = vi.spyOn(ctx.goals, 'openHostPromptAdmission').mockImplementation((channel, id) => {
        const admission = originalOpen(channel, id)
        if (admission === undefined) return undefined
        return {
          stage(target, message) {
            stageCalls.push(message)
            const ticket = admission.stage(target, message)
            return {
              commit() {
                commitSpy()
                ticket.commit()
              },
              revoke() {
                revokeSpy()
                ticket.revoke()
              },
            }
          },
        }
      })

      let thrownMessage: UserMessage | undefined
      built.followup.mockImplementationOnce((message) => {
        thrownMessage = message
        throw new Error('followup enqueue failed')
      })

      const voice = startAliyunVoiceFixture(ctx, sessionId, agent, true)
      const call = await voice.registry.start({ sessionId })
      const ui: LiveUiEvent[] = []
      call.subscribe(event => ui.push(event))

      const events = voice.getEvents()
      if (events.onFinalTranscript === undefined) throw new Error('expected onFinalTranscript')
      events.onFinalTranscript('tx-fail-followup', '入队失败')

      expect(openSpy).toHaveBeenCalledWith('voice', SessionId(sessionId))
      expect(stageCalls).toHaveLength(1)
      expect(commitSpy).not.toHaveBeenCalled()
      expect(revokeSpy).toHaveBeenCalledTimes(1)
      expect(ui).toContainEqual({ type: 'error', message: 'followup enqueue failed' })

      if (thrownMessage === undefined) throw new Error('expected thrown message capture')
      status = 'running'
      agentEvents(ctx, agent).emit('agent/inbox/inserted', { message: thrownMessage })
      const turn = session.append('turn/start', { turn: 1 })
      agentEvents(ctx, agent).emit('agent/inbox/claimed', { message: thrownMessage, turn: 1 })
      session.append('user/message', thrownMessage, { surfaceOp: 'append' })
      expect(ctx.goals.hasDirectPromptAdmission(agent, thrownMessage.id, turn.seq, null)).toBe(false)
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await call.close()

      // Verify steer enqueue failure also revokes synchronously.
      status = 'running'
      session.append('turn/start', { turn: 2 })
      built.steer.mockImplementationOnce(() => {
        throw new Error('steer enqueue failed')
      })
      const steerCall = await voice.registry.start({ sessionId })
      const steerUi: LiveUiEvent[] = []
      steerCall.subscribe(event => steerUi.push(event))
      const steerEvents = voice.getEvents()
      if (steerEvents.onFinalTranscript === undefined) throw new Error('expected onFinalTranscript')
      steerEvents.onFinalTranscript('tx-fail-steer', '转向失败')

      expect(stageCalls).toHaveLength(2)
      expect(commitSpy).not.toHaveBeenCalled()
      expect(revokeSpy).toHaveBeenCalledTimes(2)
      expect(steerUi).toContainEqual({ type: 'error', message: 'steer enqueue failed' })
      await steerCall.close()
    } finally {
      detachAgent()
      await ctx.fiber.dispose()
    }
  })

  it('strips <spoken> tags from LiveTranscript and preserves reply/TTS when user.speech.started fires silently during tool execution', async () => {
    const f = await fixture()
    try {
      f.providerEvents.onFinalTranscript!('u-tool-1', '帮我查一下状态')
      f.claim(0, 1)
      f.ctx.emit('session/event', f.session, {
        type: 'assistant/message',
        seq: SessionSeq(1),
        time: 1,
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          stream: [],
          message: createAssistantMessage({
            content: [{ type: 'tool-call', id: ToolCallId('tc-silent-barge'), name: 'lookup', arguments: '{}' }],
            source: { provider: 'fake', model: 'fake' },
          }),
        },
      })
      // Background noise / speech_started while tool runs (before any TTS starts) MUST NOT drop the turn's answer!
      f.providerEvents.onEvent({ type: 'user.speech.started', itemId: 'noise-mid-tool' })
      f.reply(1, '<spoken>已经查完了，一切正常。</spoken>\n\n详细日志如下。', 2)
      f.end(1)
      await settle()
      expect(f.speak).toHaveBeenCalledTimes(1)
      expect(f.speak.mock.calls[0]?.[0]).toBe('已经查完了，一切正常。')
      const assistantTranscript = f.ui.find(
        event => event.type === 'transcript' && event.transcript?.role === 'assistant',
      )
      expect(assistantTranscript?.type === 'transcript' ? assistantTranscript.transcript?.text : '').not.toContain('<spoken>')
      expect(assistantTranscript?.type === 'transcript' ? assistantTranscript.transcript?.text : '').toContain('已经查完了，一切正常。')
    } finally {
      await f.call.close()
    }
  })

  it('delivers single-model Skydive barge-in reply and TTS when msg1 is retired and msg2 is steered into the same turn, while blocking foreign manual input', async () => {
    const built = createTestAgent('skydive-barge-session', [])
    const { agent, ctx, session, followup, steer } = built
    let status: AgentStatus = 'idle'
    Object.defineProperty(agent, 'status', { get: () => status, configurable: true })

    let providerEvents!: VoiceProviderEvents
    const speak = vi.fn(async (_text: string, _id: string) => {})
    const provider: VoiceProvider = {
      kind: 'aliyun',
      sessionOwned: true,
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, events) => {
        providerEvents = events
        return {
          kind: 'aliyun',
          callId: 'skydive-barge-call',
          transport: 'aliyun-websocket',
          sessionOwned: true,
          speak,
          cancelSpeech: vi.fn(async () => {}),
          connect: async () => {},
          send: vi.fn(async () => {}),
          sendAudio: vi.fn(async () => {}),
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => agent, { aliyun: provider, turnSettleMs: 0 })
    const call = await registry.start({ sessionId: 'skydive-barge-session', skydive: true })
    const ui: LiveUiEvent[] = []
    call.subscribe(event => ui.push(event))

    const emitTurnStart = (turn: number, seq: number) => {
      session.append('turn/start', { turn })
      ctx.emit('session/event', session, { type: 'turn/start', seq: SessionSeq(seq), time: seq, data: { turn } })
    }
    const emitReply = (turn: number, text: string, seq: number) => {
      ctx.emit('session/event', session, {
        type: 'assistant/message',
        seq: SessionSeq(seq),
        time: seq,
        surfaceOp: 'append',
        data: {
          turn,
          step: 1,
          stream: [],
          message: createAssistantMessage({
            content: [{ type: 'text', text }],
            source: { provider: 'fake', model: 'fake' },
          }),
        },
      })
    }
    const emitTurnEnd = (turn: number, seq: number) => {
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
      ctx.emit('session/event', session, {
        type: 'turn/end',
        seq: SessionSeq(seq),
        time: seq,
        data: { turn, reason: { kind: 'completed' } },
      })
    }

    try {
      // 1. Utterance 1 enters Turn 1 via followup and is claimed.
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 'sd-u1' })
      providerEvents.onFinalTranscript?.('sd-u1', '打开记事本')
      await vi.waitFor(() => { expect(followup).toHaveBeenCalledTimes(1) })
      const msg1 = followup.mock.calls[0]?.[0]
      if (!msg1) throw new Error('expected msg1')
      status = 'running'
      emitTurnStart(1, 1)
      ctx.emit('agent/inbox/claimed', { agent, message: msg1, turn: 1 })

      // 2. User barges in during Turn 1: msg1 is retired via retireSkydiveCommand() and msg2 is steered into SAME Turn 1!
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 'sd-u2' })
      providerEvents.onFinalTranscript?.('sd-u2', '改成打开计算器')
      await vi.waitFor(() => { expect(steer).toHaveBeenCalledTimes(1) })
      const msg2 = steer.mock.calls[0]?.[0]
      if (!msg2) throw new Error('expected msg2')
      ctx.emit('agent/inbox/claimed', { agent, message: msg2, turn: 1 })

      // 3. Turn 1 finishes -> msg2's finalText & TTS MUST be delivered (not dropped).
      emitReply(1, '好的，已经打开计算器。', 2)
      emitTurnEnd(1, 3)
      await settle()
      expect(speak).toHaveBeenCalledExactlyOnceWith('好的，已经打开计算器。', expect.any(String))
      expect(ui).toContainEqual({
        type: 'transcript',
        transcript: { role: 'assistant', text: '好的，已经打开计算器。', turn: 1, final: true },
      })

      // 4. Turn 2: barge-in PLUS a foreign/manual desktop message claimed in Turn 2 MUST still block attribution!
      status = 'idle'
      speak.mockClear()
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 'sd-u3' })
      providerEvents.onFinalTranscript?.('sd-u3', '打开浏览器')
      await vi.waitFor(() => { expect(followup).toHaveBeenCalledTimes(2) })
      const msg3 = followup.mock.calls[1]?.[0]
      if (!msg3) throw new Error('expected msg3')
      status = 'running'
      emitTurnStart(2, 10)
      ctx.emit('agent/inbox/claimed', { agent, message: msg3, turn: 2 })

      providerEvents.onEvent({ type: 'user.speech.started', itemId: 'sd-u4' })
      providerEvents.onFinalTranscript?.('sd-u4', '改成打开设置')
      await vi.waitFor(() => { expect(steer).toHaveBeenCalledTimes(2) })
      const msg4 = steer.mock.calls[1]?.[0]
      if (!msg4) throw new Error('expected msg4')
      ctx.emit('agent/inbox/claimed', { agent, message: msg4, turn: 2 })
      const foreignManual = createUserMessage({ content: [{ type: 'text', text: '手动桌面消息' }], source: { kind: 'user' } })
      ctx.emit('agent/inbox/claimed', { agent, message: foreignManual, turn: 2 })

      emitReply(2, '不该播报的混合回复', 11)
      emitTurnEnd(2, 12)
      await settle()
      expect(speak).not.toHaveBeenCalled()
    } finally {
      await call.close()
    }
  })
})
