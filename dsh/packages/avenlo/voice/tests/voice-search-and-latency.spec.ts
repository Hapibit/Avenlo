import { Duplex } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket as WsSocket } from 'ws'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  createAssistantMessage,
  createToolResultMessage,
  LlmAdapter,
  LlmAttemptId,
  ToolCallId,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { AliyunVoiceProvider } from '../src/aliyun/client.ts'
import { LiveCallRegistry, type LiveUiEvent } from '../src/controller.ts'
import { WORKER_HANDOFF_PREFACE } from '../src/handoff.ts'
import { VOICE_SESSION_SUMMARY_GUIDANCE, renderLiveInstructions } from '../src/prompts.ts'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.ts'
import { createDetachedTestSession, createTestAgent } from './test-doubles.ts'

type WireFrame = Record<string, unknown>

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function waitFor<T>(check: () => T | undefined, timeoutMs = 4_000): Promise<T> {
  const startedAt = Date.now()
  while (true) {
    const value = check()
    if (value !== undefined) return value
    if (Date.now() - startedAt > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 40; i += 1) await Promise.resolve()
}

async function createMockAliyunServer() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve, reject) => {
    wss.once('listening', resolve)
    wss.once('error', reject)
  })
  const frames: WireFrame[] = []
  let activeSocket: WsSocket | undefined
  wss.on('connection', (socket) => {
    activeSocket = socket
    socket.send(JSON.stringify({ type: 'session.created', session: { id: 'srv-omni-1' } }))
    socket.on('message', (raw) => {
      const bytes = Buffer.isBuffer(raw) ? raw : Buffer.concat(Array.isArray(raw) ? raw : [Buffer.from(raw)])
      let frame: WireFrame
      try {
        frame = JSON.parse(bytes.toString('utf8')) as WireFrame
      } catch (error) {
        // Ignore malformed frame in fixture.
        void error
        return
      }
      frames.push(frame)
      if (frame.type === 'session.update') {
        socket.send(JSON.stringify({ type: 'session.updated', session: { id: 'srv-omni-1' } }))
      }
    })
  })
  const address = wss.address()
  if (address === null || typeof address === 'string') throw new Error('expected numeric ws port')
  const url = `ws://127.0.0.1:${address.port}`
  cleanups.push(async () => {
    activeSocket?.terminate()
    await new Promise<void>((resolve) => { wss.close(() => { resolve() }) })
  })
  return {
    url,
    frames,
    send(event: unknown) {
      if (!activeSocket) throw new Error('server socket not connected')
      activeSocket.send(JSON.stringify(event))
    },
    waitForFrame: (predicate: (frame: WireFrame) => boolean) => waitFor(() => frames.find(predicate)),
  }
}

function createAudioDuplex() {
  const frames: (Buffer | string)[] = []
  const socket = Object.assign(
    new Duplex({
      read() {},
      write(_chunk, _encoding, cb) { cb() },
    }),
    {
      send: vi.fn((data: Buffer | string) => { frames.push(data) }),
    },
  )
  return { socket, frames }
}

const RICH_SEARCH_MARKDOWN = [
  '### 谷歌最新模型概览',
  '',
  '谷歌目前主力发布的最新模型系列是 **Gemini 2.5 Pro** 与 **Gemini 2.5 Flash**，'
  + '主打原生多模态推理和更长上下文。其中 Pro 版侧重复杂代码与深度推理，Flash 版主打低延迟与高性价比。',
  '',
  '| 模型 | 定位 | 参考来源 |',
  '| --- | --- | --- |',
  '| Gemini 2.5 Pro | 旗舰推理与编码 | '
  + '[Google Blog](https://blog.google/technology/google-deepmind/gemini-model-updates) |',
  '| Gemini 2.5 Flash | 高效通用与快速响应 | [DeepMind Docs](https://ai.google.dev/gemini-api/docs/models) |',
  '',
  '参考来源：',
  '- [Gemini 官方博客](https://blog.google/technology/google-deepmind/gemini-model-updates)',
  '- https://ai.google.dev/gemini-api/docs/models',
].join('\n')
const MARKED_SEARCH_REPLY = `<spoken>谷歌目前发布的主力模型有 Gemini 2.5 Pro 和 Gemini 2.5 Flash。</spoken>\n\n${RICH_SEARCH_MARKDOWN}`

describe('R8 search repetition, gating, spoken distillation, and desensitized telemetry', () => {
  it('dispatches Omni search immediately on final ASR, blocks early speech, speaks summary once, and logs trace', async () => {
    const server = await createMockAliyunServer()
    const emittedTraceEvents: Array<{ stage: string; detail?: string; ts: number }> = []

    const built = createTestAgent('search-omni-session')
    built.ctx.on('avenlo/skydive-trace', (ev) => { emittedTraceEvents.push(ev) })
    const provider = new AliyunVoiceProvider({
      DASHSCOPE_API_KEY: 'test-secret-key-value',
      DASHSCOPE_BASE_URL: server.url,
      ALIYUN_REALTIME_MODEL: 'qwen3.8-omni-flash-realtime',
      ALIYUN_VOICE_ID: 'Cherry',
    }, { allowLoopback: true })
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'search-omni-session' })
    cleanups.push(() => call.close())

    const audio = createAudioDuplex()
    await call.attachAudio?.(audio.socket)
    server.send({ type: 'session.started', session: { id: 'srv-omni-1' } })

    server.send({ type: 'input_audio_buffer.speech_stopped' })
    server.send({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'asr-turn-1',
      transcript: '查一下谷歌最新的模型',
    })
    await waitFor(() => (built.followup.mock.calls.length > 0 ? true : undefined))

    // 1. Direct ASR immediately enqueues the Session task without waiting 2.5s.
    expect(built.followup).toHaveBeenCalledTimes(1)
    const sentPrompt = built.followup.mock.calls[0]?.[0]
    if (!sentPrompt) throw new Error('expected immediate ASR followup')

    // 2. Redundant model tool delegation for the same utterance must NOT double-enqueue.
    server.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-early',
      call_id: 'call-dup-1',
      name: 'voice_delegate_task',
      arguments: JSON.stringify({ text: '查一下谷歌最新的模型' }),
    })
    server.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-early-repeat',
      call_id: 'call-dup-2',
      name: 'voice_delegate_task',
      arguments: JSON.stringify({ text: '查一下谷歌最新的模型' }),
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(built.followup).toHaveBeenCalledTimes(1)

    // 3. Early unsolicited Omni guess audio before Session finishes must be blocked & cancelled.
    const validPcm = Buffer.from(new Int16Array([1200, -1400, 900, -600]).buffer)
    server.send({
      type: 'response.audio.delta',
      response_id: 'resp-early',
      delta: validPcm.toString('base64'),
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(audio.frames.filter(frame => Buffer.isBuffer(frame))).toHaveLength(0)

    // 4. Session claims turn, emits tool-call progress commentary, completes tool & final Markdown answer.
    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: sentPrompt, turn: 1 })
    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(1),
      time: 10,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          content: [
            { type: 'text', text: '我先搜索一下谷歌最新模型资料。' },
            { type: 'tool-call', id: ToolCallId('search-1'), name: 'web_search', arguments: '{}' },
          ],
          source: { provider: 'mock', model: 'mock' },
        }),
      },
    })
    const toolResult = createToolResultMessage({
      callId: ToolCallId('search-1'),
      isError: false,
      content: [{ type: 'text', text: 'Gemini 2.5 Pro and Flash results' }],
    })
    built.ctx.emit('session/event', built.session, {
      type: 'tool/result',
      seq: SessionSeq(2),
      time: 20,
      surfaceOp: 'append',
      data: { turn: 1, step: 1, message: toolResult },
    })

    // Before turn/end, commentary & status receipts must NOT emit any response.create.
    await new Promise(resolve => setTimeout(resolve, 40))
    const preFinishCreates = server.frames.filter(frame => frame.type === 'response.create')
    expect(preFinishCreates).toHaveLength(0)

    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(3),
      time: 30,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 2,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'text', text: RICH_SEARCH_MARKDOWN }],
          source: { provider: 'mock', model: 'mock' },
        }),
      },
    })
    built.ctx.emit('session/event', built.session, {
      type: 'turn/end',
      seq: SessionSeq(4),
      time: 40,
      data: { turn: 1, reason: { kind: 'completed' } },
    })

    await waitFor(() => {
      const creates = server.frames.filter(frame => frame.type === 'response.create')
      return creates.length > 0 ? creates : undefined
    })
    await new Promise(resolve => setTimeout(resolve, 40))

    // 5. Exactly ONE response.create for the verified answer, and spoken text contains no raw Markdown/URLs.
    expect(server.frames.filter(frame => frame.type === 'response.create')).toHaveLength(1)
    const itemCreates = server.frames.filter(frame => frame.type === 'conversation.item.create')
    const speakableText = itemCreates
      .map(frame => JSON.stringify(frame))
      .find(serialized => serialized.includes('Agent Final Message'))
    expect(speakableText).toBeDefined()
    expect(speakableText).toContain('Gemini 2.5 Pro')
    expect(speakableText).not.toContain('https://')
    expect(speakableText).not.toContain('###')
    expect(speakableText).not.toContain('| --- |')

    // 6. Verified audio from the real answer flows to the browser audio socket, preceded by playback-trace.
    server.send({ type: 'response.created', response: { id: 'resp-final-1' } })
    server.send({
      type: 'response.audio.delta',
      response_id: 'resp-final-1',
      delta: validPcm.toString('base64'),
    })
    await waitFor(() => (audio.frames.some(frame => Buffer.isBuffer(frame)) ? true : undefined))
    expect(audio.frames.filter(frame => Buffer.isBuffer(frame))).toHaveLength(1)
    expect(audio.frames.some(frame => typeof frame === 'string' && frame.includes('playback-trace'))).toBe(true)

    // 7. Desensitized trace records correlated call + turn milestones without leaking speech/URLs/secrets.
    const emittedStages = new Set(emittedTraceEvents.map(ev => ev.stage))
    for (const stage of ['speech_stopped', 'asr_final', 'turn_end']) {
      expect(emittedStages.has(stage)).toBe(true)
    }
    const joinedTrace = JSON.stringify(emittedTraceEvents)
    expect(joinedTrace).not.toContain('查一下谷歌最新的模型')
    expect(joinedTrace).not.toContain('Gemini 2.5 Pro')
    expect(joinedTrace).not.toContain('https://')
    expect(joinedTrace).not.toContain('test-secret-key-value')
  })

  it('delivers a shared answer across concurrent delegations only once on speakable channel', async () => {
    const sentMessages: unknown[] = []
    let providerEvents: VoiceProviderEvents | undefined
    const built = createTestAgent('shared-omni-session')
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, events) => {
        providerEvents = events
        return {
          kind: 'aliyun',
          callId: 'shared-call',
          transport: 'aliyun-websocket',
          connect: async () => {},
          send: async (message) => { sentMessages.push(message) },
          sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'shared-omni-session' })
    cleanups.push(() => call.close())
    if (!providerEvents) throw new Error('expected provider events')

    providerEvents.onEvent({
      type: 'delegation.created',
      item: { type: 'delegation', target: 'client', id: 'del-A', content: [{ type: 'input_text', text: '查谷歌模型' }] },
    })
    providerEvents.onEvent({
      type: 'delegation.created',
      item: { type: 'delegation', target: 'client', id: 'del-B', content: [{ type: 'input_text', text: '顺便看下版本' }] },
    })
    const msgA = built.followup.mock.calls[0]?.[0]
    const msgB = built.followup.mock.calls[1]?.[0]
    if (!msgA || !msgB) throw new Error('expected two delegations')
    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: msgA, turn: 5 })
    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: msgB, turn: 5 })

    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(1),
      time: 10,
      surfaceOp: 'append',
      data: {
        turn: 5,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'text', text: RICH_SEARCH_MARKDOWN }],
          source: { provider: 'mock', model: 'mock' },
        }),
      },
    })
    built.ctx.emit('session/event', built.session, {
      type: 'turn/end',
      seq: SessionSeq(2),
      time: 20,
      data: { turn: 5, reason: { kind: 'completed' } },
    })
    await settle()

    const speakables = sentMessages.filter(
      (item): item is { type: string; channel?: string; delegation_item_id?: string } =>
        typeof item === 'object' && item !== null && 'type' in item && item.type === 'delegation.context.append'
        && (!('channel' in item) || item.channel !== 'commentary'),
    )
    expect(speakables).toHaveLength(1)
    expect(speakables[0]?.delegation_item_id).toBe('del-A')
  })

  it('speaks committed ordinary and tool-backed replies once', async () => {
    const built = createTestAgent('owned-voice-session')
    let events: VoiceProviderEvents | undefined
    const speak = vi.fn(async (_text: string, _id: string) => {})
    const speakSegment = vi.fn(async (_text: string, _id: string, _opts?: { finish?: boolean }) => {})
    const finishSpeech = vi.fn(async (_id: string) => {})
    const cancelSpeech = vi.fn(async () => {})
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, nextEvents) => {
        events = nextEvents
        return {
          kind: 'aliyun',
          callId: 'owned-call-1',
          transport: 'aliyun-websocket',
          sessionOwned: true,
          speak,
          speakSegment,
          finishSpeech,
          cancelSpeech,
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'owned-voice-session' })
    cleanups.push(() => call.close())
    if (!events?.onFinalTranscript) throw new Error('expected onFinalTranscript')

    const ui: LiveUiEvent[] = []
    const emittedTraceEvents: Array<{ stage: string; detail?: string; ts: number }> = []
    built.ctx.on('avenlo/skydive-trace', (ev) => { emittedTraceEvents.push(ev) })
    call.subscribe(event => ui.push(event))

    // A question about the term “搜索” uses the same committed reply path.
    const qaReply = '二叉搜索树是一种**有序**的二叉树。左小右大'
    events.onFinalTranscript('qa-1', '什么是二叉搜索树')
    const qaMsg = built.followup.mock.calls[0]?.[0]
    if (!qaMsg) throw new Error('expected qa followup')
    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: qaMsg, turn: 1 })
    const qaAttempt = LlmAttemptId('att-qa')
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'start', attemptId: qaAttempt, revision: 1, turn: 1, step: 1 },
    })
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'chunk',
        attemptId: qaAttempt,
        revision: 1,
        index: 0,
        time: 1,
        chunk: { type: 'text-delta', index: 0, text: qaReply },
      },
    })
    await settle()
    expect(speak).not.toHaveBeenCalled()
    expect(speakSegment).not.toHaveBeenCalled()
    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(1),
      time: 10,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'text', text: qaReply }],
          source: { provider: 'mock', model: 'mock' },
        }),
      },
    })
    built.ctx.emit('session/event', built.session, {
      type: 'turn/end',
      seq: SessionSeq(2),
      time: 20,
      data: { turn: 1, reason: { kind: 'completed' } },
    })
    await settle()
    expect(speak).toHaveBeenCalledOnce()
    expect(speak.mock.calls[0]?.[0]).toBe('二叉搜索树是一种有序的二叉树。左小右大')
    expect(speakSegment).not.toHaveBeenCalled()

    // Reset mocks for search turn ("查一下谷歌最新的模型").
    speak.mockClear()
    speakSegment.mockClear()
    finishSpeech.mockClear()
    cancelSpeech.mockClear()
    ui.length = 0

    events.onSpeechStopped?.()
    events.onFinalTranscript('search-1', '查一下谷歌最新的模型')
    expect(ui.some(event => event.type === 'phase' && event.phase === 'working')).toBe(true)
    const searchMsg = built.followup.mock.calls[1]?.[0]
    if (!searchMsg) throw new Error('expected search followup')
    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: searchMsg, turn: 2 })

    const searchStep1 = LlmAttemptId('att-search-1')
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'start', attemptId: searchStep1, revision: 1, turn: 2, step: 1 },
    })
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'chunk',
        attemptId: searchStep1,
        revision: 1,
        index: 0,
        time: 30,
        chunk: { type: 'block-start', index: 0, blockType: 'tool-call' },
      },
    })
    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(3),
      time: 31,
      surfaceOp: 'append',
      data: {
        turn: 2,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'tool-call', id: ToolCallId('search-2'), name: 'web_search', arguments: '{}' }],
          source: { provider: 'mock', model: 'mock' },
        }),
      },
    })
    const toolResult2 = createToolResultMessage({
      callId: ToolCallId('search-2'),
      isError: false,
      content: [{ type: 'text', text: 'Google Gemini 2.5 Pro' }],
    })
    built.ctx.emit('session/event', built.session, {
      type: 'tool/result',
      seq: SessionSeq(4),
      time: 40,
      surfaceOp: 'append',
      data: { turn: 2, step: 1, message: toolResult2 },
    })

    // Step 2 streams `<spoken>` lead summary before detailed Markdown + URLs.
    const searchStep2 = LlmAttemptId('att-search-2')
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'start', attemptId: searchStep2, revision: 2, turn: 2, step: 2 },
    })
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'chunk',
        attemptId: searchStep2,
        revision: 2,
        index: 0,
        time: 45,
        chunk: {
          type: 'text-delta',
          index: 0,
          text: '<spoken>谷歌目前发布的主力模型有 Gemini 2.5 Pro 和 Gemini 2.5 Flash。',
        },
      },
    })
    await settle()
    // First `<spoken>` sentence starts streaming TTS BEFORE `</spoken>` and `turn/end`.
    expect(speakSegment).toHaveBeenCalledTimes(1)
    expect(speakSegment.mock.calls[0]?.[0]).toBe('谷歌目前发布的主力模型有 Gemini 2.5 Pro 和 Gemini 2.5 Flash。')
    expect(speakSegment.mock.calls[0]?.[2]).toEqual({ finish: false })
    expect(speak).not.toHaveBeenCalled()

    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'chunk',
        attemptId: searchStep2,
        revision: 2,
        index: 1,
        time: 47,
        chunk: {
          type: 'text-delta',
          index: 1,
          text: `</spoken>\n\n${RICH_SEARCH_MARKDOWN}\n`,
        },
      },
    })
    await settle()
    expect(finishSpeech).toHaveBeenCalledTimes(1)

    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(5),
      time: 50,
      surfaceOp: 'append',
      data: {
        turn: 2,
        step: 2,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'text', text: MARKED_SEARCH_REPLY }],
          source: { provider: 'mock', model: 'mock' },
        }),
      },
    })
    built.ctx.emit('session/event', built.session, {
      type: 'turn/end',
      seq: SessionSeq(6),
      time: 55,
      data: { turn: 2, reason: { kind: 'completed' } },
    })
    await settle()

    // Spoken summary was streamed ONCE before turn/end and is NOT repeated on turn/end.
    expect(speak).not.toHaveBeenCalled()
    expect(speakSegment).toHaveBeenCalledTimes(1)
    const spokenPayload = speakSegment.mock.calls[0]?.[0] ?? ''
    expect(spokenPayload).toContain('Gemini 2.5 Pro')
    expect(spokenPayload).not.toContain('https://')
    expect(spokenPayload).not.toContain('###')
    expect(spokenPayload).not.toContain('| --- |')
    expect(emittedTraceEvents.some(ev => ev.stage === 'turn_end')).toBe(true)
  })

  it('includes spoken-first summary guidance in prompts', () => {
    expect(VOICE_SESSION_SUMMARY_GUIDANCE).toContain('<spoken>')
    expect(VOICE_SESSION_SUMMARY_GUIDANCE).toContain('presentationMeta')
    expect(VOICE_SESSION_SUMMARY_GUIDANCE).toContain('结论')
    expect(VOICE_SESSION_SUMMARY_GUIDANCE).toContain('URL')
    expect(WORKER_HANDOFF_PREFACE).toContain('<spoken>')
    expect(WORKER_HANDOFF_PREFACE).toContain('presentationMeta')
    expect(renderLiveInstructions()).toContain('1–3 short sentences')
  })

  it('deduplicates tool-first then ASR-late, same-event replays, and allows intentional next-turn repeats', async () => {
    const server = await createMockAliyunServer()
    const built = createTestAgent('dedup-utterance-session')
    const provider = new AliyunVoiceProvider({
      DASHSCOPE_API_KEY: 'test-secret-key-value',
      DASHSCOPE_BASE_URL: server.url,
      ALIYUN_REALTIME_MODEL: 'qwen3.8-omni-flash-realtime',
      ALIYUN_VOICE_ID: 'Cherry',
    }, { allowLoopback: true })
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'dedup-utterance-session' })
    cleanups.push(() => call.close())

    server.send({ type: 'session.started', session: { id: 'srv-dedup' } })
    server.send({ type: 'input_audio_buffer.speech_stopped' })
    // Tool delegation arrives BEFORE final ASR for the same utterance.
    server.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-tool-first',
      call_id: 'call-tool-first',
      name: 'voice_delegate_task',
      arguments: JSON.stringify({ text: '查一下谷歌最新的模型' }),
    })
    await waitFor(() => (built.followup.mock.calls.length === 1 ? true : undefined))
    const firstMsg = built.followup.mock.calls[0]?.[0]
    if (!firstMsg) throw new Error('expected first followup')

    // Late final ASR for the exact same utterance arrives + replayed event -> still 1 followup ID.
    server.send({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'asr-late-1',
      transcript: '查一下谷歌最新的模型',
    })
    server.send({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'asr-late-1',
      transcript: '查一下谷歌最新的模型',
    })
    server.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-tool-first',
      call_id: 'call-tool-first',
      name: 'voice_delegate_task',
      arguments: JSON.stringify({ text: '查一下谷歌最新的模型' }),
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(built.followup).toHaveBeenCalledTimes(1)

    // Complete turn 1.
    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: firstMsg, turn: 1 })
    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(1),
      time: 10,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'text', text: '第一轮结论。' }],
          source: { provider: 'mock', model: 'mock' },
        }),
      },
    })
    built.ctx.emit('session/event', built.session, {
      type: 'turn/end',
      seq: SessionSeq(2),
      time: 20,
      data: { turn: 1, reason: { kind: 'completed' } },
    })
    await settle()

    // Turn 2: user intentionally repeats the exact same phrase after barge-in / new speech boundary -> must mint a 2nd message ID.
    server.send({ type: 'input_audio_buffer.speech_started' })
    server.send({ type: 'input_audio_buffer.speech_stopped' })
    server.send({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'asr-turn-2',
      transcript: '查一下谷歌最新的模型',
    })
    await waitFor(() => (built.followup.mock.calls.length === 2 ? true : undefined))
    const secondMsg = built.followup.mock.calls[1]?.[0]
    expect(secondMsg?.id).toBeDefined()
    expect(secondMsg?.id).not.toBe(firstMsg.id)
  })

  it('blocks ungranted Omni audio and late PCM or delegation from a cancelled response', async () => {
    const server = await createMockAliyunServer()
    const built = createTestAgent('grant-gate-session')
    const built2 = createTestAgent('grant-gate-session-2')
    let activeSession = 'grant-gate-session'
    const provider = new AliyunVoiceProvider({
      DASHSCOPE_API_KEY: 'test-secret-key-value',
      DASHSCOPE_BASE_URL: server.url,
      ALIYUN_REALTIME_MODEL: 'qwen3.8-omni-flash-realtime',
      ALIYUN_VOICE_ID: 'Cherry',
    }, { allowLoopback: true })
    const registry = new LiveCallRegistry(
      id => (id === 'grant-gate-session' ? built.agent : id === 'grant-gate-session-2' ? built2.agent : undefined),
      { aliyun: provider },
    )
    const call = await registry.start({ sessionId: activeSession })
    cleanups.push(() => call.close())

    const audio = createAudioDuplex()
    await call.attachAudio?.(audio.socket)
    server.send({ type: 'session.started', session: { id: 'srv-gate' } })
    const validPcm = Buffer.from(new Int16Array([1500, -1600, 1200, -900]).buffer)

    // 1. Unsolicited Omni audio BEFORE any ASR or Session grant MUST be dropped.
    server.send({ type: 'response.created', response: { id: 'resp-unsolicited-0' } })
    server.send({ type: 'response.audio.delta', response_id: 'resp-unsolicited-0', delta: validPcm.toString('base64') })
    await new Promise(resolve => setTimeout(resolve, 35))
    expect(audio.frames.filter(frame => Buffer.isBuffer(frame))).toHaveLength(0)

    // 2. Session answers -> response.create emitted -> user stops immediately BEFORE response.created arrives
    // -> late response.created + late PCM at 750ms MUST NOT play.
    server.send({ type: 'input_audio_buffer.speech_stopped' })
    server.send({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'asr-gate-1',
      transcript: '查一下谷歌最新的模型',
    })
    await waitFor(() => (built.followup.mock.calls.length === 1 ? true : undefined))
    const msg = built.followup.mock.calls[0]?.[0]
    if (!msg) throw new Error('expected gate followup')
    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: msg, turn: 1 })
    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(1),
      time: 10,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'text', text: '结论是 Gemini 2.5 Pro。' }],
          source: { provider: 'mock', model: 'mock' },
        }),
      },
    })
    built.ctx.emit('session/event', built.session, {
      type: 'turn/end',
      seq: SessionSeq(2),
      time: 20,
      data: { turn: 1, reason: { kind: 'completed' } },
    })
    await waitFor(() => (server.frames.some(frame => frame.type === 'response.create') ? true : undefined))

    // User immediately stops before response.created returns.
    await call.cancelSpeech()
    server.send({ type: 'response.created', response: { id: 'resp-late-stopped' } })
    await server.waitForFrame(frame => frame.type === 'response.cancel' && frame.response_id === 'resp-late-stopped')
    await new Promise(resolve => setTimeout(resolve, 760))
    server.send({ type: 'input_audio_buffer.speech_started' })
    server.send({ type: 'response.audio.delta', response_id: 'resp-late-stopped', delta: validPcm.toString('base64') })
    server.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-late-stopped',
      call_id: 'late-repeated-search',
      name: 'voice_delegate_task',
      arguments: JSON.stringify({ text: '查一下谷歌最新的模型' }),
    })
    await new Promise(resolve => setTimeout(resolve, 35))
    expect(audio.frames.filter(frame => Buffer.isBuffer(frame))).toHaveLength(0)
    expect(built.followup).toHaveBeenCalledTimes(1)

    // 3. Switching to session 2 closes the previous call and keeps late PCM blocked.
    activeSession = 'grant-gate-session-2'
    const call2 = await registry.start({ sessionId: activeSession })
    cleanups.push(() => call2.close())
    server.send({ type: 'response.audio.delta', response_id: 'resp-late-stopped', delta: validPcm.toString('base64') })
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(audio.frames.filter(frame => Buffer.isBuffer(frame))).toHaveLength(0)
  })

  it('keeps the call alive after rapid interruptions exhaust Omni response retries', async () => {
    const server = await createMockAliyunServer()
    const built = createTestAgent('omni-busy-recovery')
    const session = createDetachedTestSession(built.agent.id)
    const provider = new AliyunVoiceProvider({
      DASHSCOPE_API_KEY: 'test-secret-key-value',
      DASHSCOPE_BASE_URL: server.url,
      ALIYUN_REALTIME_MODEL: 'qwen3.8-omni-flash-realtime',
    }, { allowLoopback: true })
    const registry = new LiveCallRegistry(() => ({ ...built.agent, session }), { aliyun: provider })
    const call = await registry.start({ sessionId: 'omni-busy-recovery' })
    cleanups.push(() => call.close())
    const audio = createAudioDuplex()
    await call.attachAudio?.(audio.socket)
    const events: LiveUiEvent[] = []
    call.subscribe((event) => { events.push(event) })
    const firstPcm = Buffer.from([1, 8, 3, 9])
    const stalePcm = Buffer.from([2, 4, 6, 8])
    const nextPcm = Buffer.from([9, 2, 5, 8])
    const sendFinal = (id: string, transcript: string) => {
      server.send({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript })
    }
    const sendAudio = (id: string, pcm: Buffer) => {
      server.send({ type: 'response.audio.delta', response_id: id, delta: pcm.toString('base64') })
    }

    sendFinal('first', '你好')
    server.send({ type: 'response.created', response: { id: 'first-response' } })
    sendAudio('first-response', firstPcm)
    await waitFor(() => audio.frames.find(frame => Buffer.isBuffer(frame)))

    server.send({ type: 'input_audio_buffer.speech_started' })
    sendAudio('first-response', stalePcm)
    server.send({ type: 'input_audio_buffer.speech_stopped' })
    server.send({ type: 'response.created', response: { id: 'early-response' } })
    sendAudio('early-response', stalePcm)
    await server.waitForFrame(frame => frame.type === 'response.cancel' && frame.response_id === 'early-response')
    sendFinal('second', '听得到吗')

    const busy = { type: 'error', error: { code: 'response_already_in_progress' } }
    for (let attempt = 1; attempt <= 3; attempt++) {
      await waitFor(() => server.frames.filter(frame => frame.type === 'response.create').length === attempt || undefined)
      server.send(busy)
      if (attempt < 3) server.send({ type: 'response.done', response: { id: `prior-${attempt}`, status: 'cancelled' } })
    }

    // Same transport accepts the next utterance and only forwards its new audio window.
    server.send({ type: 'input_audio_buffer.speech_started' })
    server.send({ type: 'input_audio_buffer.speech_stopped' })
    sendFinal('third', '在吗')
    server.send({ type: 'response.created', response: { id: 'third-response' } })
    sendAudio('early-response', stalePcm)
    sendAudio('third-response', nextPcm)
    const recovered = await waitFor(() => {
      const failure = events.find(event => event.type === 'error' || event.type === 'closed')
      return failure ?? (audio.frames.filter(frame => Buffer.isBuffer(frame)).length === 2 ? 'heard-next-turn' : undefined)
    })
    expect(recovered).toBe('heard-next-turn')
    expect(audio.frames.filter(frame => Buffer.isBuffer(frame))).toEqual([firstPcm, nextPcm])
    const recognized = session.snapshotEvents().filter(event => event.type === 'command/run')
    expect(recognized.map(event => event.data.args)).toEqual(['你好', '听得到吗', '在吗'])

    server.send({ type: 'error', error: { code: 'invalid_api_key' } })
    await waitFor(() => events.find(event => event.type === 'error'))
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', code: 'API_KEY_INVALID' }))
    await waitFor(() => events.find(event => event.type === 'closed'))
  }, 10_000)

  it('forwards verbal confirmations in Omni mode to the session instead of swallowing them as greetings', async () => {
    const server = await createMockAliyunServer()
    const built = createTestAgent('omni-verbal-confirm')
    const provider = new AliyunVoiceProvider({
      DASHSCOPE_API_KEY: 'test-secret-key-value',
      DASHSCOPE_BASE_URL: server.url,
      ALIYUN_REALTIME_MODEL: 'qwen3.8-omni-flash-realtime',
    }, { allowLoopback: true })
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'omni-verbal-confirm' })
    cleanups.push(() => call.close())
    const audio = createAudioDuplex()
    await call.attachAudio?.(audio.socket)

    server.send({ type: 'input_audio_buffer.speech_started', item_id: 'confirm-turn-1' })
    server.send({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'confirm-turn-1',
      transcript: '好的',
    })
    server.send({ type: 'input_audio_buffer.speech_stopped', item_id: 'confirm-turn-1' })

    const forwarded = await waitFor(() => (built.followup.mock.calls.length > 0 ? built.followup.mock.calls[0]?.[0] : undefined))
    expect(JSON.stringify(forwarded)).toContain('好的')
  })

  it('keeps the Omni grant when speech stop follows the same final transcript', async () => {
    const server = await createMockAliyunServer()
    const built = createTestAgent('omni-late-stop')
    const provider = new AliyunVoiceProvider({
      DASHSCOPE_API_KEY: 'test-secret-key-value',
      DASHSCOPE_BASE_URL: server.url,
      ALIYUN_REALTIME_MODEL: 'qwen3.8-omni-flash-realtime',
    }, { allowLoopback: true })
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'omni-late-stop' })
    cleanups.push(() => call.close())
    const audio = createAudioDuplex()
    await call.attachAudio?.(audio.socket)

    server.send({ type: 'input_audio_buffer.speech_started', item_id: 'same-turn' })
    server.send({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'same-turn',
      transcript: '你好',
    })
    server.send({ type: 'input_audio_buffer.speech_stopped', item_id: 'same-turn' })
    server.send({ type: 'response.created', response: { id: 'same-turn-response' } })
    const pcm = Buffer.from([1, 8, 3, 9])
    server.send({ type: 'response.audio.delta', response_id: 'same-turn-response', delta: pcm.toString('base64') })

    await waitFor(() => audio.frames.find(frame => Buffer.isBuffer(frame) && frame.equals(pcm)))
    expect(server.frames).not.toContainEqual(expect.objectContaining({ type: 'response.cancel' }))
  })

  it.each([
    { kind: 'summary', text: MARKED_SEARCH_REPLY, spoken: 'Gemini 2.5 Pro' },
    {
      kind: 'table',
      text: ['| Model | Detail |', '| --- | --- |', ...Array<string>(20).fill('| Gemini | detailed table entry |')].join('\n'),
      spoken: undefined,
    },
    { kind: 'code', text: `\`\`\`javascript\n${'console.log("detailed result")\n'.repeat(20)}\`\`\``, spoken: undefined },
    { kind: 'details', text: `### 明细\n${'- 单项来源与详情\n'.repeat(20).trimEnd()}`, spoken: undefined },
  ])('applies the spoken-answer contract to $kind content in AgentLoop', async ({ text, spoken: expectedSpeech }) => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(PluginState)
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeRuntimeContext: true } })
    await ctx.plugin(AgentLoop, { agents: [] })

    ctx.tools.register(defineTool({
      name: 'web_search',
      description: 'Search latest model releases',
      parameters: { query: { type: 'string', required: true } },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      execute: async () => 'Gemini 2.5 Pro and Flash results from Google Blog',
    }))

    const observedPrompts: string[] = []
    let callStep = 0
    class SearchSummaryAdapter extends LlmAdapter {
      override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        observedPrompts.push(JSON.stringify(options.messages))
        const step = callStep++
        if (step === 0) {
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: ToolCallId('real-search-1'),
              name: 'web_search',
              arguments: JSON.stringify({ query: 'google latest model' }),
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: `${text}\n` }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['voice-search-model'], new SearchSummaryAdapter())
    const agent = await ctx.agentLoop.create(SessionId('real-loop-owned'), {
      provider: 'voice-search-model',
      model: 'voice-search-model',
    })

    let providerEvents: VoiceProviderEvents | undefined
    const speak = vi.fn(async (_text: string, _id: string) => {})
    const speakSegment = vi.fn(async (_text: string, _id: string, _opts?: { finish?: boolean }) => {})
    const finishSpeech = vi.fn(async (_id: string) => {})
    const cancelSpeech = vi.fn(async () => {})
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, events) => {
        providerEvents = events
        return {
          kind: 'aliyun',
          callId: 'loop-call-1',
          transport: 'aliyun-websocket',
          sessionOwned: true,
          speak,
          speakSegment,
          finishSpeech,
          cancelSpeech,
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(id => (id === 'real-loop-owned' ? agent : undefined), { aliyun: provider, ctx })
    const call = await registry.start({ sessionId: 'real-loop-owned' })
    cleanups.push(() => call.close())
    if (!providerEvents?.onFinalTranscript) throw new Error('expected provider onFinalTranscript')
    const ui: LiveUiEvent[] = []
    const emittedTraceEvents: Array<{ stage: string; detail?: string; ts: number }> = []
    ctx.on('avenlo/skydive-trace', (ev) => { emittedTraceEvents.push(ev) })
    call.subscribe(event => ui.push(event))

    providerEvents.onEvent({ type: 'session.started', session: { id: 'loop-call-1' } })
    providerEvents.onFinalTranscript('u-loop-1', '查一下谷歌最新的模型')
    await agent.whenIdle()
    await settle()

    // 1. Real logical model received VOICE_SESSION_SUMMARY_GUIDANCE in runtime context (2 LLM steps, 0 extra LLM call).
    expect(callStep).toBe(2)
    expect(
      observedPrompts[0]?.replaceAll('\\\\u003c', '<').replaceAll('\\\\u003e', '>'),
    ).toContain(VOICE_SESSION_SUMMARY_GUIDANCE)
    const spoken = speak.mock.calls[0]?.[0] ?? speakSegment.mock.calls[0]?.[0]
    if (expectedSpeech === undefined) {
      expect(speak).not.toHaveBeenCalled()
      expect(speakSegment).not.toHaveBeenCalled()
    } else {
      expect(speakSegment).toHaveBeenCalledTimes(1)
      expect(speak).not.toHaveBeenCalled()
      expect(spoken).toContain(expectedSpeech)
      expect(spoken).not.toMatch(/https?:\/\/|[|`]|console\.log|单项来源与详情/u)
    }
    const finalTranscript = ui.find(
      event => event.type === 'transcript' && event.transcript?.role === 'assistant' && event.transcript.final,
    )
    const expectedDisplayText = text.replace(/^<spoken>([\s\S]*?)<\/spoken>\s*/u, '$1\n\n').trim()
    expect(finalTranscript?.type === 'transcript' ? finalTranscript.transcript?.text : '').toBe(expectedDisplayText)
    expect(agent.session.deriveMessages().flatMap(message => message.role === 'assistant'
      ? message.content.flatMap(block => block.type === 'text' ? [block.text] : []) : [])).toContain(text)
    // 3. When sessionOwned has no speech_stopped event, asr_final trace explicitly marks missing=speech_stopped + wallclock ts.
    const asrTrace = emittedTraceEvents.find(ev => ev.stage === 'asr_final')
    expect(asrTrace).toBeDefined()
    expect(asrTrace?.detail).toContain('missing=speech_stopped')
    expect(typeof asrTrace?.ts).toBe('number')
  })

  it('keeps long unmarked answers silent and speaks marked answers after text-then-tool turns', async () => {
    const built = createTestAgent('boundary-owned-session')
    let events: VoiceProviderEvents | undefined
    const speak = vi.fn(async (_text: string, _id: string) => {})
    const speakSegment = vi.fn(async (_text: string, _id: string, _opts?: { finish?: boolean }) => {})
    const finishSpeech = vi.fn(async (_id: string) => {})
    const cancelSpeech = vi.fn(async () => {})
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, nextEvents) => {
        events = nextEvents
        return {
          kind: 'aliyun',
          callId: 'boundary-call',
          transport: 'aliyun-websocket',
          sessionOwned: true,
          speak,
          speakSegment,
          finishSpeech,
          cancelSpeech,
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'boundary-owned-session' })
    cleanups.push(() => call.close())
    if (!events?.onFinalTranscript) throw new Error('expected boundary onFinalTranscript')

    // An unmarked long answer remains text-only when selection is unavailable.
    events.onFinalTranscript('b1', '给我详细列个长清单')
    const msg1 = built.followup.mock.calls[0]?.[0]
    if (!msg1) throw new Error('expected first boundary message')
    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: msg1, turn: 1 })
    const att1 = LlmAttemptId('att-long-1')
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'start', attemptId: att1, revision: 1, turn: 1, step: 1 },
    })
    for (const [idx, sentence] of [
      '第一句结论已经非常清晰明了啦。',
      '第二句补充第一个关键重点说明。',
      '第三句补充第二个关键重点说明。',
      '第四句开始不应再继续逐句朗读出去，详情请看列表。',
      '第五句同样应该被语音预算截断，只留在文字界面中展示。',
    ].entries()) {
      built.ctx.emit('agent/assistant-stream', {
        agent: built.agent,
        frame: {
          type: 'chunk',
          attemptId: att1,
          revision: 1,
          index: idx,
          time: idx + 1,
          chunk: { type: 'text-delta', index: idx, text: sentence },
        },
      })
    }
    const fullLong = [
      '第一句结论已经非常清晰明了啦。',
      '第二句补充第一个关键重点说明。',
      '第三句补充第二个关键重点说明。',
      '第四句开始不应再继续逐句朗读出去，详情请看列表。',
      '第五句同样应该被语音预算截断，只留在文字界面中展示。',
    ].join('')
    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(1),
      time: 10,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'text', text: fullLong }],
          source: { provider: 'mock', model: 'mock' },
        }),
      },
    })
    built.ctx.emit('session/event', built.session, {
      type: 'turn/end',
      seq: SessionSeq(2),
      time: 11,
      data: { turn: 1, reason: { kind: 'completed' } },
    })
    await settle()
    expect(speak).not.toHaveBeenCalled()
    expect(speakSegment).not.toHaveBeenCalled()

    // Boundary 2: A natural request stays silent while the model produces a preamble and executes tools.
    speak.mockClear()
    speakSegment.mockClear()
    finishSpeech.mockClear()
    cancelSpeech.mockClear()

    events.onFinalTranscript('b2', '谷歌现在最新的模型是什么？')
    const msg2 = built.followup.mock.calls[1]?.[0]
    if (!msg2) throw new Error('expected second boundary message')
    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: msg2, turn: 2 })
    const att2Step1 = LlmAttemptId('att-pretext-tool')
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'start', attemptId: att2Step1, revision: 1, turn: 2, step: 1 },
    })
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'chunk',
        attemptId: att2Step1,
        revision: 1,
        index: 0,
        time: 20,
        chunk: { type: 'text-delta', index: 0, text: '我先帮你查一下。' },
      },
    })
    await settle()
    expect(speakSegment).not.toHaveBeenCalled()
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'chunk',
        attemptId: att2Step1,
        revision: 1,
        index: 1,
        time: 21,
        chunk: { type: 'block-start', index: 1, blockType: 'tool-call' },
      },
    })
    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(3),
      time: 22,
      surfaceOp: 'append',
      data: {
        turn: 2,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          content: [
            { type: 'text', text: '我先帮你查一下。' },
            { type: 'tool-call', id: ToolCallId('pretext-search'), name: 'web_search', arguments: '{}' },
          ],
          source: { provider: 'mock', model: 'mock' },
        }),
      },
    })
    const toolRes = createToolResultMessage({
      callId: ToolCallId('pretext-search'),
      isError: false,
      content: [{ type: 'text', text: 'Gemini 2.5 Pro' }],
    })
    built.ctx.emit('session/event', built.session, {
      type: 'tool/result',
      seq: SessionSeq(4),
      time: 25,
      surfaceOp: 'append',
      data: { turn: 2, step: 1, message: toolRes },
    })
    const att2Step2 = LlmAttemptId('att-pretext-final')
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'start', attemptId: att2Step2, revision: 2, turn: 2, step: 2 },
    })
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'chunk',
        attemptId: att2Step2,
        revision: 2,
        index: 0,
        time: 30,
        chunk: { type: 'text-delta', index: 0, text: `${MARKED_SEARCH_REPLY}\n` },
      },
    })
    await settle()
    expect(speakSegment).toHaveBeenCalledTimes(1)
    expect(speakSegment.mock.calls[0]?.[2]).toEqual({ finish: true })

    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(5),
      time: 31,
      surfaceOp: 'append',
      data: {
        turn: 2,
        step: 2,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'text', text: MARKED_SEARCH_REPLY }],
          source: { provider: 'mock', model: 'mock' },
        }),
      },
    })
    built.ctx.emit('session/event', built.session, {
      type: 'turn/end',
      seq: SessionSeq(6),
      time: 32,
      data: { turn: 2, reason: { kind: 'completed' } },
    })
    await settle()
    expect(speak).not.toHaveBeenCalled()
    expect(speakSegment).toHaveBeenCalledTimes(1)
    const finalSpoken = speakSegment.mock.calls[0]?.[0] ?? ''
    expect(finalSpoken).toContain('Gemini 2.5 Pro')
  })

  it('streams prefix-labelled spoken summaries and immediately cancels on tool-call or barge-in', async () => {
    const built = createTestAgent('stream-cancel-session')
    let events: VoiceProviderEvents | undefined
    const speak = vi.fn(async (_text: string, _id: string) => {})
    const speakSegment = vi.fn(async (_text: string, _id: string, _opts?: { finish?: boolean }) => {})
    const finishSpeech = vi.fn(async (_id: string) => {})
    const cancelSpeech = vi.fn(async () => {})
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, nextEvents) => {
        events = nextEvents
        return {
          kind: 'aliyun',
          callId: 'stream-cancel-call',
          transport: 'aliyun-websocket',
          sessionOwned: true,
          speak,
          speakSegment,
          finishSpeech,
          cancelSpeech,
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'stream-cancel-session' })
    cleanups.push(() => call.close())
    if (!events?.onFinalTranscript) throw new Error('expected stream-cancel onFinalTranscript')

    // 1. Prefix-labelled `口头结论：` streams sentences before turn/end and stops at `\n\n`.
    events.onFinalTranscript('p1', '汇报一下当前结论')
    const m1 = built.followup.mock.calls[0]?.[0]
    if (!m1) throw new Error('expected m1')
    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: m1, turn: 1 })
    const attPrefix = LlmAttemptId('att-prefix-1')
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'start', attemptId: attPrefix, revision: 1, turn: 1, step: 1 },
    })
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'chunk',
        attemptId: attPrefix,
        revision: 1,
        index: 0,
        time: 1,
        chunk: { type: 'text-delta', index: 0, text: '**口头结论：** 第一句口头结论已经核实完毕。' },
      },
    })
    await settle()
    expect(speakSegment).toHaveBeenCalledTimes(1)
    expect(speakSegment.mock.calls[0]?.[0]).toBe('第一句口头结论已经核实完毕。')
    expect(speakSegment.mock.calls[0]?.[2]).toEqual({ finish: false })

    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'chunk',
        attemptId: attPrefix,
        revision: 1,
        index: 1,
        time: 2,
        chunk: { type: 'text-delta', index: 1, text: '第二句口头补充\n\n### 详情列表\n| A | B |' },
      },
    })
    await settle()
    expect(speakSegment).toHaveBeenCalledTimes(2)
    expect(speakSegment.mock.calls[1]?.[0]).toBe('第二句口头补充')
    expect(speakSegment.mock.calls[1]?.[2]).toEqual({ finish: true })

    const prefixFull = '**口头结论：** 第一句口头结论已经核实完毕。第二句口头补充\n\n### 详情列表\n| A | B |'
    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(1),
      time: 3,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'text', text: prefixFull }],
          source: { provider: 'mock', model: 'mock' },
        }),
      },
    })
    built.ctx.emit('session/event', built.session, {
      type: 'turn/end',
      seq: SessionSeq(2),
      time: 4,
      data: { turn: 1, reason: { kind: 'completed' } },
    })
    await settle()
    expect(speak).not.toHaveBeenCalled()
    expect(speakSegment).toHaveBeenCalledTimes(2)

    // 2. If a streaming step unexpectedly emits a tool-call block after `<spoken>`, cancel that step's speech immediately.
    speakSegment.mockClear()
    cancelSpeech.mockClear()
    events.onFinalTranscript('p2', '再查一次')
    const m2 = built.followup.mock.calls[1]?.[0]
    if (!m2) throw new Error('expected m2')
    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: m2, turn: 2 })
    const attAbort = LlmAttemptId('att-tool-cancel')
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'start', attemptId: attAbort, revision: 2, turn: 2, step: 1 },
    })
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'chunk',
        attemptId: attAbort,
        revision: 2,
        index: 0,
        time: 10,
        chunk: { type: 'text-delta', index: 0, text: '<spoken>意外提前开口的一句话。' },
      },
    })
    await settle()
    expect(speakSegment).toHaveBeenCalledTimes(1)
    cancelSpeech.mockClear()

    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'chunk',
        attemptId: attAbort,
        revision: 2,
        index: 1,
        time: 11,
        chunk: { type: 'block-start', index: 1, blockType: 'tool-call' },
      },
    })
    await settle()
    expect(cancelSpeech).toHaveBeenCalledTimes(1)
  })
})
