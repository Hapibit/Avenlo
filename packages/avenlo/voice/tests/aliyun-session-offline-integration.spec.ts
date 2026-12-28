import type { EventEmitter } from 'node:events'
import { Duplex } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { createAssistantMessage, createToolResultMessage, LlmAttemptId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session-store'
import { createDetachedTestSession } from './test-doubles.ts'
import { parseEvent } from '../src/aliyun/asr.js'
import { AliyunVoiceProvider } from '../src/aliyun/client.js'
import { LiveCallRegistry } from '../src/controller.js'
import { AliyunSessionVoiceProvider } from '../src/provider/aliyun-asr-tts.js'
import { createTestAgent } from './test-doubles.js'

interface FixtureSocket extends EventEmitter {
  sent: (string | Buffer)[]
  event(event: string, payload?: object): void
}

const sockets = vi.hoisted(() => [] as FixtureSocket[])
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events')
  return { default: class extends EventEmitter implements FixtureSocket {
    sent: (string | Buffer)[] = []

    constructor() {
      super()
      sockets.push(this)
      queueMicrotask(() => { this.emit('open') })
    }

    send(data: string | Buffer): void { this.sent.push(data) }

    close(): void { this.emit('close') }

    event(event: string, payload: object = {}): void {
      const command = this.sent.find(value => typeof value === 'string')
      if (command === undefined) throw new Error('missing inference command')
      const id = parseEvent(Buffer.from(command)).header?.task_id
      if (id === undefined) throw new Error('missing inference task identity')
      this.emit('message', Buffer.from(JSON.stringify({ header: { task_id: id, event }, payload })), false)
    }
  } }
})

async function settle(): Promise<void> {
  for (let index = 0; index < 50; index++) await Promise.resolve()
}

async function startSessionVoice(omni?: AliyunVoiceProvider, turnSettleMs = 0) {
  sockets.length = 0
  const built = createTestAgent('synthetic-session')
  const provider = new AliyunSessionVoiceProvider({
    resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'synthetic' }),
    resolveVoice: () => 'synthetic-cloned-voice',
    ...(omni === undefined ? {} : { recognition: omni }),
  })
  const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, turnSettleMs })
  const starting = registry.start({ sessionId: built.session.id })
  await settle()
  const asr = sockets[0]
  if (asr === undefined) throw new Error('missing ASR socket')
  if (omni === undefined) asr.event('task-started')
  else {
    asr.emit('message', Buffer.from(JSON.stringify({ type: 'session.created', session: { id: 'omni-session' } })), false)
    await settle()
    asr.emit('message', Buffer.from(JSON.stringify({ type: 'session.updated', session: { id: 'omni-session' } })), false)
  }
  return { ...built, asr, call: await starting }
}

it('routes real registry and Aliyun protocol through fake sockets and session agent', async () => {
  const { agent, ctx, session, followup, asr, call } = await startSessionVoice()
  const other = createDetachedTestSession(SessionId('other-session'))
  const audio = Object.assign(new Duplex({ read() {}, write(_chunk, _encoding, done) { done() } }), {
    send: vi.fn<(data: string | Buffer) => void>(),
  })
  await call.attachAudio?.(audio)
  try {
    audio.emit('message', Buffer.from([1, 2]))
    await settle()
    expect(asr.sent).toContainEqual(Buffer.from([1, 2]))
    asr.event('result-generated', { output: { sentence: { sentence_end: true, text: '没有段标识的结果' } } })
    asr.event('result-generated', { output: { sentence: { sentence_id: 1, sentence_end: true, text: '你好' } } })
    asr.event('result-generated', { output: { sentence: { sentence_id: 1, sentence_end: true, text: '你好' } } })
    expect(followup).toHaveBeenCalledTimes(1)
    const message = followup.mock.lastCall?.[0]
    if (message === undefined) throw new Error('missing recognized input')
    expect(message.content).toEqual([{ type: 'text', text: '你好' }])
    ctx.emit('agent/inbox/claimed', { agent, message, turn: 8 })
    const attemptId = LlmAttemptId('abandoned-answer')
    ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', attemptId, revision: 1, turn: 8, step: 1 } })
    ctx.emit('agent/assistant-stream', { agent, frame: {
      type: 'chunk', attemptId, revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: '这是尚未确认的回复。' },
    } })
    await settle()
    expect(sockets).toHaveLength(1)
    const reply = (target: Session, text: string): void => {
      ctx.emit('session/event', target, {
        type: 'assistant/message',
        seq: SessionSeq(1),
        time: 1,
        surfaceOp: 'append',
        data: {
          turn: 8, step: 1, stream: [],
          message: createAssistantMessage({ content: [{ type: 'text', text }], source: { provider: 'fake', model: 'fake' } }),
        },
      })
    }
    reply(other, '错误')
    reply(session, '正确回复')
    ctx.emit('session/event', session, {
      type: 'turn/end', seq: SessionSeq(2), time: 2, data: { turn: 8, reason: { kind: 'completed' } },
    })
    await settle()
    const tts = sockets[1]
    if (tts === undefined) throw new Error('missing TTS socket')
    expect(JSON.parse(tts.sent[0]?.toString() ?? '{}')).toMatchObject({ payload: { parameters: { voice: 'synthetic-cloned-voice' } } })
    tts.event('task-started')
    await settle()
    expect(tts.sent.some(value => typeof value === 'string' && value.includes('正确回复'))).toBe(true)
    expect(tts.sent.some(value => typeof value === 'string' && value.includes('错误'))).toBe(false)
    tts.emit('message', Buffer.from([3, 4]), true)
    expect(audio.send).toHaveBeenCalledWith(Buffer.from([3, 4]))
    await call.cancelSpeech()
    tts.emit('message', Buffer.from([5, 6]), true)
    expect(audio.send).not.toHaveBeenCalledWith(Buffer.from([5, 6]))
    audio.emit('close')
  } finally {
    await call.close()
    audio.destroy()
  }
})

it.each(['ASR interim recognition', 'active microphone audio'])('keeps a long continuation open with %s', async (activity) => {
  vi.useFakeTimers()
  const { asr, call, followup } = await startSessionVoice(undefined, 300)
  const audio = new Duplex({ read() {}, write(_chunk, _encoding, done) { done() } })
  await call.attachAudio?.(audio)
  const segment = (id: number, text: string, flags: { sentence_begin?: boolean; sentence_end?: boolean } = {}): void => {
    asr.event('result-generated', { output: { sentence: { sentence_id: id, text, ...flags } } })
  }
  try {
    await vi.advanceTimersByTimeAsync(675)
    segment(1, '', { sentence_begin: true })
    await vi.advanceTimersByTimeAsync(6_800)
    segment(2, '', { sentence_begin: true })
    await vi.advanceTimersByTimeAsync(159)
    const first = '请查一下知识库里的云杉值班手册，周末值班要去哪个会议室？'
    segment(1, first, { sentence_end: true })
    await vi.advanceTimersByTimeAsync(2_700)
    if (activity === 'ASR interim recognition') {
      segment(2, '告诉我答案和资料', { sentence_end: false })
    } else {
      const pcm16 = Buffer.alloc(640)
      for (let offset = 0; offset < pcm16.length; offset += 2) pcm16.writeInt16LE(1_200, offset)
      audio.emit('data', pcm16)
    }
    await vi.advanceTimersByTimeAsync(310)
    expect(followup).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(22)
    const continuation = '告诉我答案和资料出处。'
    segment(2, continuation, { sentence_end: true })
    await vi.advanceTimersByTimeAsync(300)
    expect(followup).toHaveBeenCalledOnce()
    expect(followup.mock.lastCall?.[0].content).toEqual([{ type: 'text', text: first + continuation }])

    await vi.advanceTimersByTimeAsync(1_000)
    segment(3, '', { sentence_begin: true })
    segment(3, '另外，停车位在哪里？', { sentence_end: true })
    await vi.advanceTimersByTimeAsync(300)
    expect(followup).toHaveBeenCalledTimes(2)
    expect(followup.mock.lastCall?.[0].content).toEqual([{ type: 'text', text: '另外，停车位在哪里？' }])
  } finally {
    await call.close()
    audio.destroy()
    vi.useRealTimers()
  }
})

it('releases pending recognition when a begun segment stops progressing', async () => {
  vi.useFakeTimers()
  const { asr, call, followup } = await startSessionVoice(undefined, 300)
  const audio = new Duplex({ read() {}, write(_chunk, _encoding, done) { done() } })
  await call.attachAudio?.(audio)
  try {
    asr.event('result-generated', { output: { sentence: { sentence_id: 2, sentence_begin: true } } })
    asr.event('result-generated', { output: { sentence: { sentence_id: 1, sentence_end: true, text: '值班地点在哪？' } } })
    await vi.advanceTimersByTimeAsync(2_900)
    audio.emit('data', Buffer.alloc(640))
    asr.event('result-generated', { output: { sentence: { sentence_id: 2, text: '', sentence_end: false } } })
    asr.event('result-generated', { output: { sentence: { sentence_id: 0, heartbeat: true, text: 'heartbeat' } } })
    expect(followup).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(100)
    expect(followup).toHaveBeenCalledOnce()
    expect(followup.mock.lastCall?.[0].content).toEqual([{ type: 'text', text: '值班地点在哪？' }])
  } finally {
    await call.close()
    audio.destroy()
    vi.useRealTimers()
  }
})

it('keeps one Omni question when local speech resumes before the remote next-segment event', async () => {
  vi.useFakeTimers()
  const omni = new AliyunVoiceProvider({
    DASHSCOPE_API_KEY: 'synthetic', DASHSCOPE_WORKSPACE_ID: 'example-workspace',
  }, { transcriptionOnly: true })
  const { asr, call, followup } = await startSessionVoice(omni, 300)
  const audio = new Duplex({ read() {}, write(_chunk, _encoding, done) { done() } })
  await call.attachAudio?.(audio)
  const wire = (event: object): void => { asr.emit('message', Buffer.from(JSON.stringify(event)), false) }
  const pcm16 = Buffer.alloc(640)
  for (let offset = 0; offset < pcm16.length; offset += 2) pcm16.writeInt16LE(1_200, offset)
  try {
    await vi.advanceTimersByTimeAsync(1_440)
    wire({ type: 'input_audio_buffer.speech_started', item_id: 'first' })
    await vi.advanceTimersByTimeAsync(5_884)
    wire({ type: 'input_audio_buffer.speech_stopped', item_id: 'first' })
    await vi.advanceTimersByTimeAsync(140)
    const question = '请查一下知识库里的云杉值班手册，周末值班要去哪个会议室？'
    wire({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'first', transcript: question })
    await vi.advanceTimersByTimeAsync(36)
    audio.emit('data', pcm16)
    await vi.advanceTimersByTimeAsync(274)
    expect(followup).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(244)
    wire({ type: 'input_audio_buffer.speech_started', item_id: 'second' })
    await vi.advanceTimersByTimeAsync(2_871)
    wire({ type: 'input_audio_buffer.speech_stopped', item_id: 'second' })
    await vi.advanceTimersByTimeAsync(178)
    expect(followup).not.toHaveBeenCalled()
    const continuation = '告诉我答案和资料出处。'
    wire({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'second', transcript: continuation })
    await vi.advanceTimersByTimeAsync(300)
    expect(followup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: [{ type: 'text', text: question + continuation }] }))

    await vi.advanceTimersByTimeAsync(1_000)
    wire({ type: 'input_audio_buffer.speech_started', item_id: 'other' })
    wire({ type: 'input_audio_buffer.speech_stopped', item_id: 'other' })
    wire({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'other', transcript: '出入口几点关闭？' })
    await vi.advanceTimersByTimeAsync(300)
    expect(followup).toHaveBeenCalledTimes(2)
    expect(followup.mock.lastCall?.[0].content).toEqual([{ type: 'text', text: '出入口几点关闭？' }])
  } finally {
    await call.close()
    audio.destroy()
    vi.useRealTimers()
  }
})

it('routes a natural Omni document question once and speaks only the sourced Session answer', async () => {
  const omni = new AliyunVoiceProvider({
    DASHSCOPE_API_KEY: 'synthetic', DASHSCOPE_WORKSPACE_ID: 'example-workspace',
  }, { transcriptionOnly: true })
  const { agent, ctx, session, followup, asr, call } = await startSessionVoice(omni)
  const audio = Object.assign(new Duplex({ read() {}, write(_chunk, _encoding, done) { done() } }), {
    send: vi.fn<(data: string | Buffer) => void>(),
  })
  const transcript = vi.fn()
  call.subscribe((event) => { if (event.type === 'transcript') transcript(event.transcript) })
  await call.attachAudio?.(audio)
  const wire = (event: object): void => {
    asr.emit('message', Buffer.from(JSON.stringify(event)), false)
  }
  try {
    expect(JSON.parse(asr.sent[0]?.toString() ?? '{}')).toMatchObject({
      type: 'session.update', session: { modalities: ['text'], input_audio_transcription: { model: 'qwen3-asr-flash-realtime' } },
    })
    const question = '手册里写的设备休眠时间是多久？'
    wire({ type: 'input_audio_buffer.speech_started', item_id: 'one-segment' })
    wire({ type: 'input_audio_buffer.speech_stopped', item_id: 'one-segment' })
    wire({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'one-segment', transcript: question })
    wire({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'one-segment', transcript: question })
    wire({ type: 'response.created', response: { id: 'autonomous' } })
    wire({ type: 'response.audio.delta', response_id: 'autonomous', delta: Buffer.from([8, 9]).toString('base64') })
    wire({ type: 'response.done', response: { id: 'autonomous', output: [{ content: [{ transcript: '十分钟。' }] }] } })
    await settle()
    expect(followup).toHaveBeenCalledOnce()
    const message = followup.mock.lastCall?.[0]
    if (message === undefined) throw new Error('missing recognized input')
    expect(message.content).toEqual([{ type: 'text', text: question }])
    expect(message.source).toMatchObject({ kind: 'user', form: 'voice-final', transcriptId: 'one-segment' })
    expect(audio.send).not.toHaveBeenCalledWith(Buffer.from([8, 9]))
    expect(transcript).not.toHaveBeenCalledWith(expect.objectContaining({ role: 'assistant' }))
    expect(asr.sent).toContainEqual(expect.stringContaining('response.cancel'))

    ctx.emit('agent/inbox/claimed', { agent, message, turn: 6 })
    const attemptId = LlmAttemptId('draft')
    ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', attemptId, revision: 1, turn: 6, step: 1 } })
    ctx.emit('agent/assistant-stream', { agent, frame: {
      type: 'chunk', attemptId, revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: '我先看看手册。' },
    } })
    await settle()
    expect(sockets).toHaveLength(1)
    const toolCallId = ToolCallId('read-handbook')
    ctx.emit('session/event', session, { type: 'assistant/message', seq: SessionSeq(1), time: 1, surfaceOp: 'append', data: {
      turn: 6, step: 1, stream: [],
      message: createAssistantMessage({ content: [
        { type: 'tool-call', id: toolCallId, name: 'avenlo_kb_search', arguments: '{"query":"设备休眠时间"}' },
      ], source: { provider: 'fake', model: 'fake' } }),
    } })
    ctx.emit('session/event', session, { type: 'tool/result', seq: SessionSeq(2), time: 2, surfaceOp: 'append', data: {
      turn: 6, step: 1,
      message: createToolResultMessage({ callId: toolCallId, isError: false, content: [
        { type: 'text', text: '设备手册.md，第 8–9 行：设备空闲三分钟后休眠。' },
      ] }),
    } })
    await settle()
    expect(sockets).toHaveLength(1)
    const answer = '我查到了设备手册。\n\n已对照该手册的休眠章节。\n\n**口述答案：** 手册规定设备空闲三分钟后休眠。\n\n来源：设备手册.md，第 8–9 行。'
    ctx.emit('session/event', session, { type: 'assistant/message', seq: SessionSeq(3), time: 3, surfaceOp: 'append', data: {
      turn: 6, step: 2, stream: [],
      message: createAssistantMessage({ content: [{ type: 'text', text: answer }], source: { provider: 'fake', model: 'fake' } }),
    } })
    ctx.emit('session/event', session, { type: 'turn/end', seq: SessionSeq(4), time: 4, data: { turn: 6, reason: { kind: 'completed' } } })
    await settle()
    expect(transcript).toHaveBeenCalledWith(expect.objectContaining({ role: 'assistant', text: answer }))
    const tts = sockets[1]
    if (tts === undefined) throw new Error('missing TTS socket')
    tts.event('task-started')
    await settle()
    const spoken = tts.sent.filter(value => typeof value === 'string' && value.includes('continue-task'))
    expect(spoken).toHaveLength(1)
    expect(spoken[0]).toContain('手册规定设备空闲三分钟后休眠。')
    expect(spoken[0]).not.toContain('设备手册.md')
    expect(spoken[0]).not.toContain('我查到了')
    expect(spoken[0]).not.toContain('口述答案')
    tts.emit('message', Buffer.from([7, 6]), true)
    expect(audio.send).toHaveBeenCalledWith(Buffer.from([7, 6]))
    wire({ type: 'input_audio_buffer.speech_started', item_id: 'one-segment' })
    await settle()
    tts.emit('message', Buffer.from([6, 7]), true)
    expect(audio.send).toHaveBeenCalledWith(Buffer.from([6, 7]))
  } finally {
    await call.close()
    audio.destroy()
  }
})

it('closes TTS waiting for readiness when the caller starts speaking again', async () => {
  const { agent, ctx, session, followup, asr, call } = await startSessionVoice()
  const finishTurn = async (turn: number, request: string, answer: string): Promise<void> => {
    asr.event('result-generated', { output: { sentence: { sentence_id: turn, sentence_end: true, text: request } } })
    const message = followup.mock.lastCall?.[0]
    if (message === undefined) throw new Error('missing recognized input')
    ctx.emit('agent/inbox/claimed', { agent, message, turn })
    ctx.emit('session/event', session, {
      type: 'assistant/message', seq: SessionSeq(2 * turn - 1), time: 2 * turn - 1, surfaceOp: 'append',
      data: {
        turn, step: 1, stream: [],
        message: createAssistantMessage({ content: [{ type: 'text', text: answer }], source: { provider: 'fake', model: 'fake' } }),
      },
    })
    ctx.emit('session/event', session, {
      type: 'turn/end', seq: SessionSeq(2 * turn), time: 2 * turn, data: { turn, reason: { kind: 'completed' } },
    })
    await settle()
  }
  try {
    await finishTurn(1, '第一问', '这句已经被打断')
    const stale = sockets[1]
    if (stale === undefined) throw new Error('missing pending TTS socket')
    const closed = vi.fn()
    stale.once('close', closed)
    asr.event('result-generated', { output: { sentence: { sentence_id: 2, sentence_begin: true } } })
    await settle()
    expect(closed).toHaveBeenCalledOnce()
    stale.event('task-started')
    expect(stale.sent).toHaveLength(1)

    await finishTurn(2, '第二问', '这是当前回复')
    const current = sockets[2]
    if (current === undefined) throw new Error('missing current TTS socket')
    current.event('task-started')
    await settle()
    expect(current.sent).toContainEqual(expect.stringContaining('这是当前回复'))
  } finally {
    await call.close()
  }
})
