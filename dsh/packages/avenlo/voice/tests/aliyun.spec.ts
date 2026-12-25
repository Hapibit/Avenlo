import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer, type WebSocket as WsSocket } from 'ws'
import { AliyunVoiceProvider } from '../src/aliyun/client.ts'
import type { LiveServerEvent } from '../src/protocol.ts'
import type { VoiceProviderEvents } from '../src/provider/types.ts'
import { emptyTranscriptState, ingestLiveEvent } from '../src/transcript.ts'

type WireFrame = Record<string, unknown>

interface Fixture {
  wss: WebSocketServer
  url: string
  frames: WireFrame[]
  requests: Array<{ url?: string | undefined; authorization?: string | undefined }>
  connections: WsSocket[]
  waitForConnection(): Promise<WsSocket>
  waitForFrame(predicate: (frame: WireFrame) => boolean): Promise<WireFrame>
  send(event: unknown): void
  closeFromServer(code: number, reason: string): void
}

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
    if (Date.now() - startedAt > timeoutMs) throw new Error('timed out waiting for test condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

async function fixture(options: { confirm?: boolean; acknowledge?: boolean; rejectAfter?: number } = {}): Promise<Fixture> {
  const confirm = options.confirm ?? true
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve, reject) => {
    wss.once('listening', resolve)
    wss.once('error', reject)
  })
  const frames: WireFrame[] = []
  const requests: Array<{ url?: string | undefined; authorization?: string | undefined }> = []
  const connections: WsSocket[] = []

  wss.on('connection', (socket, request) => {
    connections.push(socket)
    requests.push({ url: request.url, authorization: request.headers.authorization })
    if (!confirm || (options.rejectAfter !== undefined && connections.length > options.rejectAfter)) {
      socket.close(1011, 'no session')
      return
    }
    socket.send(JSON.stringify({ type: 'session.created', session: { id: 'server-session' } }))
    socket.on('message', (raw) => {
      let frame: WireFrame
      try {
        const bytes = Buffer.isBuffer(raw) ? raw : Buffer.concat(Array.isArray(raw) ? raw : [Buffer.from(raw)])
        frame = JSON.parse(bytes.toString('utf8')) as WireFrame
      } catch {
        return
      }
      frames.push(frame)
      if (frame.type === 'session.update' && options.acknowledge !== false) {
        socket.send(JSON.stringify({ type: 'session.updated', session: { id: 'server-session' } }))
      }
    })
  })

  const address = wss.address()
  if (address === null || typeof address === 'string') throw new Error('test server has no port')
  const url = `ws://127.0.0.1:${address.port}`

  cleanups.push(async () => {
    for (const socket of connections) socket.terminate()
    await new Promise<void>((resolve) => { wss.close(() => { resolve() }) })
  })

  return {
    wss,
    url,
    frames,
    requests,
    connections,
    waitForConnection: () => waitFor(() => connections[0]),
    waitForFrame: predicate => waitFor(() => frames.find(predicate)),
    send(event) {
      const socket = connections[0]
      if (socket === undefined) throw new Error('no server connection yet')
      socket.send(JSON.stringify(event))
    },
    closeFromServer(code, reason) {
      const socket = connections[0]
      if (socket === undefined) throw new Error('no server connection yet')
      socket.close(code, reason)
    },
  }
}

function envFor(url: string): NodeJS.ProcessEnv {
  return {
    DASHSCOPE_API_KEY: 'test-key',
    DASHSCOPE_BASE_URL: url,
    ALIYUN_REALTIME_MODEL: 'qwen3.8-omni-flash-realtime',
    ALIYUN_VOICE_ID: 'Cherry',
  }
}

function recorder(): {
  events: LiveServerEvent[]
  audio: Array<{ pcm16: Buffer; responseId?: string | undefined }>
  closes: string[]
  handlers: VoiceProviderEvents
} {
  const events: LiveServerEvent[] = []
  const audio: Array<{ pcm16: Buffer; responseId?: string | undefined }> = []
  const closes: string[] = []
  return {
    events,
    audio,
    closes,
    handlers: {
      onEvent: event => events.push(event),
      onClose: reason => closes.push(reason),
      onAudio: (pcm16, responseId) => audio.push({ pcm16, responseId }),
    },
  }
}

async function startSession(
  f: Fixture,
  options: { signal?: AbortSignal; instructions?: string; voice?: string; skydive?: boolean } = {},
): Promise<ReturnType<typeof recorder> & {
  provider: AliyunVoiceProvider
  session: Awaited<ReturnType<AliyunVoiceProvider['start']>>
  abort: AbortController
}> {
  const provider = new AliyunVoiceProvider(envFor(f.url), { allowLoopback: true })
  const record = recorder()
  const abort = new AbortController()
  const session = await provider.start({
    sessionId: 'session-1',
    realtimeSessionId: 'rt-1',
    voice: options.voice ?? 'Cherry',
    instructions: options.instructions ?? 'Be concise.',
    ...(options.skydive ? { skydive: true } : {}),
    signal: options.signal ?? abort.signal,
  }, record.handlers)
  return { ...record, provider, session, abort }
}

describe('AliyunVoiceProvider status', () => {
  it('reports readiness from the DashScope environment', async () => {
    const provider = new AliyunVoiceProvider({
      DASHSCOPE_API_KEY: 'key-1',
      ALIYUN_REALTIME_MODEL: 'qwen-realtime-test',
      ALIYUN_VOICE_ID: 'Cherry',
    })
    await expect(provider.status()).resolves.toEqual({
      kind: 'aliyun',
      ready: true,
      baseUrl: 'https://dashscope.aliyuncs.com',
      model: 'qwen-realtime-test',
      voiceId: 'Cherry',
      hasKey: true,
      voices: [],
    })
  })

  it('reports a missing key without pretending to be ready', async () => {
    const status = await new AliyunVoiceProvider({}).status()
    expect(status.kind).toBe('aliyun')
    expect(status.ready).toBe(false)
    expect(status.hasKey).toBe(false)
    expect(status.voices).toEqual([])
    expect(status.error).toBeTruthy()
  })
})

describe('Aliyun realtime session', () => {
  it('connects with bearer auth, the realtime path, and a full session.update', async () => {
    const f = await fixture()
    const { session, events } = await startSession(f)
    await session.connect()
    await f.waitForConnection()

    expect(f.requests[0]?.authorization).toBe('Bearer test-key')
    expect(f.requests[0]?.url).toContain('/api-ws/v1/realtime')
    expect(f.requests[0]?.url).toContain('model=qwen3.8-omni-flash-realtime')

    const update = await f.waitForFrame(frame => frame.type === 'session.update')
    expect(update.session).toMatchObject({
      instructions: 'Be concise.',
      voice: 'Cherry',
      modalities: ['text', 'audio'],
      audio: {
        input: {
          format: {
            type: 'pcm',
            sample_rate: 16_000,
            sample_format: 's16le',
            channels: 1,
            packing: 'interleaved',
            channel_layout: 'mono',
          },
        },
        output: {
          voice: 'Cherry',
          format: { type: 'pcm', sample_rate: 24_000 },
        },
      },
      input_audio_transcription: { model: 'qwen3-asr-flash-realtime' },
      turn_detection: {
        type: 'semantic_vad_ec',
        threshold: 0.5,
        silence_duration_ms: 1200,
      },
    })
    expect(update.session).toMatchObject({
      tools: [
        {
          type: 'function',
          function: {
            name: 'voice_delegate_task',
            parameters: { properties: { text: { type: 'string' } } },
          },
        },
        {
          type: 'function',
          function: {
            name: 'voice_end_call',
          },
        },
      ],
    })
    expect(events).toContainEqual({ type: 'session.started', session: { id: 'rt-1' } })
    expect(events.filter(event => event.type === 'session.started')).toHaveLength(1)
    expect(session.kind).toBe('aliyun')
    expect(session.callId).toBe('rt-1')
    expect(session.transport).toBe('aliyun-websocket')
    expect(session.answer).toBeUndefined()
  })

  it('keeps the call pending until the provider accepts the session update', async () => {
    const f = await fixture({ acknowledge: false })
    const { session, events } = await startSession(f)
    const connected = session.connect()
    try {
      await f.waitForFrame(frame => frame.type === 'session.update')
      expect(events).not.toContainEqual({ type: 'session.started', session: { id: 'rt-1' } })
      f.send({ type: 'session.updated' })
      await connected
      expect(events).toContainEqual({ type: 'session.started', session: { id: 'rt-1' } })
    } finally {
      await session.close()
      await connected.catch(() => undefined)
    }
  })

  it('rejects a refused session update without exposing the provider error body', async () => {
    const f = await fixture({ acknowledge: false })
    const { session, events } = await startSession(f)
    const connected = session.connect()
    try {
      await f.waitForFrame(frame => frame.type === 'session.update')
      f.send({ type: 'error', error: { code: 'invalid_value', message: 'private provider details' } })
      await expect(connected).rejects.toMatchObject({
        kind: 'signaling',
        message: 'Aliyun rejected the realtime session configuration.',
      })
      expect(events).toEqual([])
    } finally {
      await session.close()
    }
  })

  it('rejects start without an API key', async () => {
    const provider = new AliyunVoiceProvider({})
    const record = recorder()
    await expect(provider.start({
      sessionId: 'session-1',
      realtimeSessionId: 'rt-1',
      voice: 'Cherry',
      instructions: 'Be concise.',
      signal: new AbortController().signal,
    }, record.handlers)).rejects.toThrow('DASHSCOPE_API_KEY')
  })

  it('rejects connect when the socket closes before session confirmation', async () => {
    const f = await fixture({ confirm: false })
    const { session } = await startSession(f)
    await expect(session.connect()).rejects.toThrow(/not connected|closed|no session/iu)
  })

  it('rejects sends before connect and is idempotent on close', async () => {
    const f = await fixture()
    const { session, closes } = await startSession(f)
    await expect(session.sendAudio(Buffer.from([1]))).rejects.toThrow('not connected')
    await session.close()
    await session.close()
    expect(closes).toEqual([])
  })

  it('sends PCM16 audio and keeps concurrent sends in order', async () => {
    const f = await fixture()
    const { session } = await startSession(f)
    await session.connect()

    const firstAudio = session.sendAudio(Buffer.from([1]))
    const text = session.send({
      type: 'session.context.append',
      content: [{ type: 'input_text', text: 'hello' }],
    })
    const lastAudio = session.sendAudio(Buffer.from([2]))
    await Promise.all([firstAudio, text, lastAudio])
    const sent = await waitFor(() => {
      const frames = f.frames.filter(frame => frame.type !== 'session.update')
      return frames.length >= 4 ? frames : undefined
    })

    expect(sent).toEqual([
      { type: 'input_audio_buffer.append', audio: 'AQ==' },
      {
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'hello' }],
        },
      },
      { type: 'response.create' },
      { type: 'input_audio_buffer.append', audio: 'Ag==' },
    ])
  })

  it('maps transcripts, audio, turn completion, and usage', async () => {
    const f = await fixture()
    const { session, events, audio } = await startSession(f)
    await session.connect()

    f.send({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item-1',
      transcript: 'Hello there',
    })
    f.send({ type: 'response.audio_transcript.delta', response_id: 'resp-1', delta: 'Hi ' })
    f.send({ type: 'response.audio_transcript.delta', response_id: 'resp-1', delta: 'there' })
    f.send({ type: 'response.audio_transcript.done', response_id: 'resp-1', transcript: 'Hi there' })
    f.send({
      type: 'response.audio.delta',
      response_id: 'resp-1',
      delta: Buffer.from([9, 8]).toString('base64'),
    })
    f.send({
      type: 'response.done',
      response: { id: 'resp-1', usage: { input_tokens: 10, output_tokens: 5 } },
    })

    await waitFor(() => events.find(event => event.type === 'session.usage.updated'))

    expect(events).toContainEqual({ type: 'input_transcript.added', item: { text: 'Hello there' } })
    const kinds = events.map(event => event.type)
    expect(kinds.indexOf('turn.created')).toBeGreaterThan(kinds.indexOf('input_transcript.added'))
    expect(kinds.indexOf('turn.created')).toBeLessThan(kinds.indexOf('turn.delta'))
    expect(events).toContainEqual({
      type: 'turn.created',
      turn: { role: 'assistant', transcript: 'Hi ' },
    })
    expect(events.filter(event => event.type === 'turn.delta')).toEqual([
      { type: 'turn.delta', delta: 'there' },
    ])
    expect(events.filter(event => event.type === 'turn.done')).toEqual([
      { type: 'turn.done', turn: { role: 'assistant', transcript: 'Hi there' } },
    ])
    expect(audio).toHaveLength(1)
    expect(audio[0]?.pcm16).toEqual(Buffer.from([9, 8]))
    expect(audio[0]?.responseId).toBe('resp-1')
    expect(events).toContainEqual({
      type: 'session.usage.updated',
      metrics: [
        { name: 'input_tokens', value: 10 },
        { name: 'output_tokens', value: 5 },
      ],
    })

    let state = emptyTranscriptState()
    for (const event of events) {
      const result = ingestLiveEvent(state, event)
      if (result === null) continue
      for (const update of Array.isArray(result) ? result : [result]) state = update.state
    }
    expect(state.user).toMatchObject({ text: 'Hello there', final: true })
    expect(state.assistant).toMatchObject({ text: 'Hi there', final: true })
  })

  it('falls back to response.done transcripts when no transcript.done arrives', async () => {
    const f = await fixture()
    const { session, events } = await startSession(f)
    await session.connect()

    f.send({
      type: 'response.done',
      response: {
        id: 'resp-7',
        output: [{ content: [{ type: 'audio', transcript: 'Final words' }] }],
      },
    })
    await waitFor(() => events.find(event => event.type === 'turn.done'))
    expect(events).toContainEqual({
      type: 'turn.created',
      turn: { role: 'assistant', transcript: 'Final words' },
    })
    expect(events).toContainEqual({
      type: 'turn.done',
      turn: { role: 'assistant', transcript: 'Final words' },
    })
  })

  it('finalizes a turn from buffered deltas when response.done has no transcript', async () => {
    const f = await fixture()
    const { session, events } = await startSession(f)
    await session.connect()

    f.send({ type: 'response.audio_transcript.delta', response_id: 'resp-8', delta: 'Partial' })
    await waitFor(() => events.find(event => event.type === 'turn.created'))
    f.send({ type: 'response.done', response: { id: 'resp-8' } })
    await waitFor(() => events.find(event => event.type === 'turn.done'))
    expect(events).toContainEqual({
      type: 'turn.done',
      turn: { role: 'assistant', transcript: 'Partial' },
    })
  })

  it('creates a delegation and acknowledges the tool call without speaking', async () => {
    const f = await fixture()
    const { session, events } = await startSession(f)
    await session.connect()

    f.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-2',
      item_id: 'item-2',
      call_id: 'call-2',
      name: 'voice_delegate_task',
      arguments: JSON.stringify({ text: 'Run the tests' }),
    })
    const delegation = await waitFor(() => events.find(event => event.type === 'delegation.created'))
    expect(delegation).toEqual({
      type: 'delegation.created',
      item: {
        type: 'delegation',
        target: 'client',
        id: 'call-2',
        content: [{ type: 'input_text', text: 'Run the tests' }],
      },
    })
    f.send({
      type: 'response.done',
      response: { id: 'resp-2', status: 'completed' },
    })
    expect(await f.waitForFrame(frame => frame.type === 'conversation.item.create')).toEqual({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: 'call-2',
        output: '{"status":"accepted"}',
      },
    })
    expect(f.frames.some(frame => frame.type === 'response.create')).toBe(false)
  })

  it('accepts request-shaped tool arguments and malformed JSON without crashing', async () => {
    const f = await fixture()
    const { session, events } = await startSession(f)
    await session.connect()

    f.send({
      type: 'response.function_call_arguments.done',
      call_id: 'call-3',
      name: 'voice_delegate_task',
      arguments: JSON.stringify({ request: 'Summarize the diff' }),
    })
    await waitFor(() => events.find(
      event => event.type === 'delegation.created' && event.item.id === 'call-3',
    ))
    expect(events).toContainEqual({
      type: 'delegation.created',
      item: {
        type: 'delegation',
        target: 'client',
        id: 'call-3',
        content: [{ type: 'input_text', text: 'Summarize the diff' }],
      },
    })

    f.send({
      type: 'response.function_call_arguments.done',
      call_id: 'call-4',
      name: 'voice_delegate_task',
      arguments: 'not json',
    })
    await waitFor(() => events.find(
      event => event.type === 'delegation.created' && event.item.id === 'call-4',
    ))
    expect(events).toContainEqual({
      type: 'delegation.created',
      item: {
        type: 'delegation',
        target: 'client',
        id: 'call-4',
        content: [{ type: 'input_text', text: 'not json' }],
      },
    })

    f.send({
      type: 'response.function_call_arguments.done',
      call_id: 'call-5',
      name: 'voice_delegate_task',
      arguments: { text: 'Explain the failure' },
    })
    await waitFor(() => events.find(
      event => event.type === 'delegation.created' && event.item.id === 'call-5',
    ))
    expect(events).toContainEqual({
      type: 'delegation.created',
      item: {
        type: 'delegation',
        target: 'client',
        id: 'call-5',
        content: [{ type: 'input_text', text: 'Explain the failure' }],
      },
    })
    // Even without response_id, each valid voice_delegate_task sends exactly 1 {"status":"accepted"} output.
    for (const callId of ['call-3', 'call-4', 'call-5']) {
      await waitFor(() => f.frames.find(
        frame => frame.type === 'conversation.item.create'
          && (frame.item as Record<string, unknown> | undefined)?.call_id === callId,
      ))
      const outputs = f.frames.filter(
        frame => frame.type === 'conversation.item.create'
          && (frame.item as Record<string, unknown> | undefined)?.call_id === callId,
      )
      expect(outputs).toHaveLength(1)
      expect((outputs[0]?.item as Record<string, unknown>).output).toBe('{"status":"accepted"}')
    }
  })

  it('does not send a cancel while idle but suppresses a response created after the stop', async () => {
    const f = await fixture()
    const { session, audio } = await startSession(f)
    await session.connect()

    await session.cancelSpeech()
    await session.sendAudio(Buffer.from([0, 0]))
    await f.waitForFrame(frame => frame.type === 'input_audio_buffer.append')
    expect(f.frames.filter(frame => frame.type === 'response.cancel')).toEqual([])

    f.send({ type: 'response.created', response: { id: 'resp-created-after-stop' } })
    f.send({ type: 'response.audio.delta', response_id: 'resp-created-after-stop', delta: 'AA==' })
    expect(await f.waitForFrame(frame => frame.type === 'response.cancel')).toEqual({
      type: 'response.cancel', response_id: 'resp-created-after-stop',
    })
    expect(audio).toEqual([])
  })

  it('handles a structured redundant cancel acknowledgement and still reports invalid credentials', async () => {
    const f = await fixture()
    const { session, events, audio } = await startSession(f)
    await session.connect()

    f.send({
      type: 'error',
      error: { code: 'response_cancel_not_active', message: 'There is no active response to cancel.' },
    })
    f.send({ type: 'response.audio.delta', response_id: 'resp-after-cancel-ack', delta: 'AA==' })
    await waitFor(() => audio[0])
    expect(events.filter(event => event.type === 'error')).toEqual([])

    f.send({ type: 'error', error: { code: 'invalid_api_key', message: 'private provider details' } })
    const failure = await waitFor(() => events.find(event => event.type === 'error'))
    expect(failure).toMatchObject({ type: 'error', code: 'API_KEY_INVALID' })
    expect(failure.message).not.toContain('private provider details')
  })

  it('ignores non-standard benign cancel errors and clears unclaimed cancelled slots', async () => {
    const f = await fixture()
    const { session, events, audio } = await startSession(f)
    await session.connect()

    await session.send({
      type: 'delegation.context.append',
      delegation_item_id: 'del-cancel-race',
      channel: 'speakable',
      content: [{ type: 'input_text', text: 'First answer.' }],
    })
    await f.waitForFrame(frame => frame.type === 'response.create')
    await session.cancelSpeech()

    f.send({
      type: 'error',
      error: { code: 'InvalidParameter', message: 'Cancellation failed: no active response found' },
    })
    f.send({
      type: 'error',
      error: { message: 'There is no active response to cancel.' },
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(events.filter(event => event.type === 'error')).toEqual([])

    const createsBefore = f.frames.filter(frame => frame.type === 'response.create').length
    await session.send({
      type: 'delegation.context.append',
      delegation_item_id: 'del-after-benign-cancel',
      channel: 'speakable',
      content: [{ type: 'input_text', text: 'Second answer.' }],
    })
    await waitFor(() => (f.frames.filter(frame => frame.type === 'response.create').length > createsBefore ? true : undefined))
    f.send({ type: 'response.created', response: { id: 'resp-after-benign' } })
    f.send({ type: 'response.audio.delta', response_id: 'resp-after-benign', delta: 'AA==' })
    await waitFor(() => audio.find(item => item.responseId === 'resp-after-benign'))
    expect(events.filter(event => event.type === 'error')).toEqual([])
    await session.close()
  })

  it('treats structured busy response error codes as retryable instead of disconnecting immediately', async () => {
    const f = await fixture()
    const { session, events } = await startSession(f)
    await session.connect()

    f.send({ type: 'response.created', response: { id: 'resp-busy-code' } })
    await session.send({
      type: 'delegation.context.append',
      delegation_item_id: 'del-busy-code',
      channel: 'speakable',
      content: [{ type: 'input_text', text: 'Final verified answer.' }],
    })
    f.send({
      type: 'error',
      error: { code: 'conversation_already_has_active_response', message: '上游当前忙，请稍后重试。' },
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(events.filter(event => event.type === 'error')).toEqual([])

    const createsBeforeDone = f.frames.filter(frame => frame.type === 'response.create').length
    f.send({ type: 'response.done', response: { id: 'resp-busy-code', status: 'completed' } })
    await waitFor(() => (f.frames.filter(frame => frame.type === 'response.create').length > createsBeforeDone ? true : undefined))
    await session.close()
  })

  it('reports post-handshake unclassified wire errors as service errors without leaking details', async () => {
    const f = await fixture()
    const { session, events } = await startSession(f)
    await session.connect()

    f.send({
      type: 'error',
      error: { code: 'server_error', type: 'server_error', param: 'response', message: 'private provider details' },
    })
    const failure = await waitFor(() => events.find(event => event.type === 'error'))
    expect(failure).toEqual({
      type: 'error',
      message: 'Aliyun realtime voice service returned an error.',
    })
    expect(JSON.stringify(failure)).not.toContain('private provider details')
    await session.close()
  })

  it('cancels speech with the active response id and reports wire errors', async () => {
    const f = await fixture()
    const { session, events, audio } = await startSession(f)
    await session.connect()

    f.send({ type: 'response.audio.delta', response_id: 'resp-9', delta: 'AA==' })
    await waitFor(() => (audio.length === 1 ? true : undefined))
    await session.cancelSpeech()
    const cancel = await f.waitForFrame(
      frame => frame.type === 'response.cancel' && frame.response_id === 'resp-9',
    )
    expect(cancel).toEqual({ type: 'response.cancel', response_id: 'resp-9' })

    f.send({ type: 'error', error: { code: 'InvalidVoice', message: 'private provider details' } })
    f.send({ type: 'response.output_item.added', item: { id: 'ignored' } })
    await waitFor(() => events.find(event => event.type === 'error'))
    const failures = events.filter(event => event.type === 'error')
    expect(failures).toEqual([{
      type: 'error', code: 'VOICE_UNAVAILABLE',
      message: 'The selected voice is unavailable. Refresh its review status or choose another voice.',
    }])
    expect(JSON.stringify(failures)).not.toContain('private provider details')
  })

  it('reports a fatal server close immediately, and a session.close message closes silently', async () => {
    const f = await fixture()
    const { session, closes } = await startSession(f)
    await session.connect()
    f.closeFromServer(1008, 'policy')

    await waitFor(() => closes[0])
    expect(closes[0]).toContain('1008')
    expect(f.connections).toHaveLength(1)

    const secondFixture = await fixture()
    const second = await startSession(secondFixture)
    await second.session.connect()
    await second.session.send({ type: 'session.close' })
    await waitFor(() => {
      const connection = secondFixture.connections[0]
      return connection !== undefined && connection.readyState === WebSocket.CLOSED ? true : undefined
    })
    expect(second.closes).toEqual([])
  })

  it('reconnects with bounded backoff on transient WS drop, replays session.update, and preserves active session', async () => {
    const f = await fixture()
    const { session, events, closes } = await startSession(f, {
      instructions: 'initial instructions',
      voice: 'Tina',
      skydive: true,
    })
    await session.connect()
    await session.send({ type: 'session.update', session: { instructions: 'steered instructions' } })
    await waitFor(() => f.frames.find(
      frame => frame.type === 'session.update'
        && (frame.session as { instructions?: string } | undefined)?.instructions === 'steered instructions',
    ))
    const framesBeforeDrop = f.frames.length
    f.closeFromServer(1011, 'transient drop')
    await waitFor(() => (f.connections[0]?.readyState === WebSocket.CLOSED ? true : undefined))
    await new Promise(resolve => setTimeout(resolve, 10))
    // Skydive must NOT queue or replay pre-disconnect audio onto a fresh WS connection.
    const staleAudio = Buffer.alloc(640, 0x2a)
    await session.sendAudio(staleAudio)

    await waitFor(() => (f.connections.length >= 2 ? f.connections[1] : undefined))
    const replayedUpdate = await waitFor(() => f.frames.slice(framesBeforeDrop).find(frame => frame.type === 'session.update'))
    expect(replayedUpdate.session).toMatchObject({
      instructions: 'steered instructions',
      voice: 'Cherry',
      turn_detection: { type: 'semantic_vad_ec', threshold: 0.45, silence_duration_ms: 500 },
    })
    await waitFor(() => events.find(event => event.type === 'session.updated'))
    expect(f.frames.slice(framesBeforeDrop).some(frame => frame.type === 'input_audio_buffer.append')).toBe(false)
    expect(events.filter(event => event.type === 'session.started')).toHaveLength(1)
    expect(closes).toEqual([])

    const framesAfterReconnect = f.frames.length
    await session.send({
      type: 'delegation.context.append',
      delegation_item_id: 'del-after-reconnect',
      channel: 'commentary',
      content: [{ type: 'input_text', text: 'still connected' }],
    })
    await waitFor(() => f.frames.slice(framesAfterReconnect).find(frame => frame.type === 'conversation.item.create'))
    await session.close()
  })

  it('does not retry fatal 4000-4099 close codes, cancels reconnect on local close(), and stops after exhausting retries', async () => {
    const fatalFixture = await fixture()
    const fatalSession = await startSession(fatalFixture)
    await fatalSession.session.connect()
    fatalFixture.closeFromServer(4001, 'auth revoked')
    await waitFor(() => fatalSession.closes[0])
    expect(fatalSession.closes[0]).toContain('4001')
    expect(fatalFixture.connections).toHaveLength(1)

    const cancelFixture = await fixture()
    const cancelled = await startSession(cancelFixture)
    await cancelled.session.connect()
    cancelFixture.closeFromServer(1011, 'drop')
    await cancelled.session.close()
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(cancelled.closes).toEqual([])
    expect(cancelFixture.connections).toHaveLength(1)

    const exhaustedFixture = await fixture({ rejectAfter: 1 })
    const exhausted = await startSession(exhaustedFixture)
    await exhausted.session.connect()
    exhaustedFixture.closeFromServer(1011, 'gone')
    await waitFor(() => exhausted.closes[0])
    expect(exhausted.closes[0]).toContain('1011')
    expect(exhaustedFixture.connections).toHaveLength(4)
  })

  it('omits response.create for commentary messages and includes it for speakable messages', async () => {
    const f = await fixture()
    const { session } = await startSession(f)
    await session.connect()

    await session.send({
      type: 'delegation.context.append',
      delegation_item_id: 'del-1',
      channel: 'commentary',
      content: [{ type: 'input_text', text: 'Worker task status: queued' }],
    })
    await session.send({
      type: 'delegation.context.append',
      delegation_item_id: 'del-1',
      channel: 'speakable',
      content: [{ type: 'input_text', text: 'Final verified answer.' }],
    })
    const sent = await waitFor(() => {
      const frames = f.frames.filter(frame => frame.type !== 'session.update')
      return frames.length >= 3 ? frames : undefined
    })

    expect(sent).toEqual([
      {
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Worker task status: queued' }],
        },
      },
      {
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Final verified answer.' }],
        },
      },
      { type: 'response.create' },
    ])
  })

  it('queues and retries busy responses, logs exhaustion without a fatal error, and drops cancelled audio frames', async () => {
    const f = await fixture()
    const { session, audio, events } = await startSession(f)
    await session.connect()
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})

    // Simulate an active prior response + colliding speakable send.
    f.send({ type: 'response.created', response: { id: 'resp-busy-1' } })
    await session.send({
      type: 'delegation.context.append',
      delegation_item_id: 'del-busy',
      channel: 'speakable',
      content: [{ type: 'input_text', text: 'Final verified conclusion.' }],
    })
    f.send({
      type: 'error',
      error: { code: 'invalid_state', message: 'Conversation already has an active response in progress' },
    })
    await new Promise(resolve => setTimeout(resolve, 25))

    const createsBeforeDone = f.frames.filter(frame => frame.type === 'response.create').length
    expect(events.filter(event => event.type === 'error')).toHaveLength(0)

    // Completing the active response automatically triggers retry for the queued speakable answer.
    f.send({ type: 'response.done', response: { id: 'resp-busy-1', status: 'completed' } })
    await waitFor(() => {
      const creates = f.frames.filter(frame => frame.type === 'response.create')
      return creates.length > createsBeforeDone ? creates : undefined
    })

    // The bounded retries end with a diagnostic and leave the transport available.
    f.send({ type: 'error', error: { message: 'Conversation already has an active response in progress' } })
    f.send({ type: 'response.done', response: { id: 'resp-busy-retry-1', status: 'completed' } })
    f.send({ type: 'error', error: { message: 'Conversation already has an active response in progress' } })
    f.send({ type: 'response.done', response: { id: 'resp-busy-retry-2', status: 'completed' } })
    f.send({ type: 'error', error: { message: 'Conversation already has an active response in progress' } })
    await waitFor(() => warnings.mock.calls.find(args => args.includes(
      '[avenlo-voice] Omni response remained busy after retries; keeping the call open',
    )))
    expect(events.filter(event => event.type === 'error')).toHaveLength(0)

    // Cancelling an active response suppresses any late audio deltas carrying its response_id.
    f.send({ type: 'response.created', response: { id: 'resp-stale-2' } })
    await new Promise(resolve => setTimeout(resolve, 15))
    await session.cancelSpeech()
    f.send({
      type: 'response.audio.delta',
      response_id: 'resp-stale-2',
      delta: Buffer.from([1, 2, 3, 4]).toString('base64'),
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(audio.filter(item => item.responseId === 'resp-stale-2')).toHaveLength(0)
    await session.close()
  })

  it('keeps new in-flight response intact when a previously cancelled response finishes late, and cancels late response.created after pre-id cancelSpeech', async () => {
    const f = await fixture()
    const { session, audio } = await startSession(f)
    await session.connect()

    // Scenario A: Old response active -> cancelSpeech() -> send new speakable (creates new response.create)
    // -> old response.done arrives BEFORE new response.created -> third speakable must still wait, not collide.
    f.send({ type: 'response.created', response: { id: 'resp-old' } })
    await new Promise(resolve => setTimeout(resolve, 15))
    await session.cancelSpeech()

    await session.send({
      type: 'delegation.context.append',
      delegation_item_id: 'del-new-1',
      channel: 'speakable',
      content: [{ type: 'input_text', text: 'First fresh conclusion.' }],
    })
    await f.waitForFrame(frame => frame.type === 'response.create')
    const createsAfterFirst = f.frames.filter(frame => frame.type === 'response.create').length

    // Old response finishes before server emits response.created for del-new-1.
    f.send({ type: 'response.done', response: { id: 'resp-old', status: 'cancelled' } })
    await new Promise(resolve => setTimeout(resolve, 15))

    await session.send({
      type: 'delegation.context.append',
      delegation_item_id: 'del-new-2',
      channel: 'speakable',
      content: [{ type: 'input_text', text: 'Second queued answer.' }],
    })
    await new Promise(resolve => setTimeout(resolve, 25))

    // Because del-new-1 is still awaiting response.created/done, del-new-2 MUST NOT emit a colliding response.create yet.
    expect(f.frames.filter(frame => frame.type === 'response.create')).toHaveLength(createsAfterFirst)

    // New response.created arrives and emits PCM normally; once done, del-new-2 flushes automatically.
    f.send({ type: 'response.created', response: { id: 'resp-new-1' } })
    f.send({
      type: 'response.audio.delta',
      response_id: 'resp-new-1',
      delta: Buffer.from([10, 20, 30, 40]).toString('base64'),
    })
    f.send({ type: 'response.audio.delta', response_id: 'resp-old', delta: Buffer.from([9, 9]).toString('base64') })
    await waitFor(() => (audio.some(item => item.responseId === 'resp-new-1') ? true : undefined))
    expect(audio.filter(item => item.responseId === 'resp-old')).toHaveLength(0)

    f.send({ type: 'response.done', response: { id: 'resp-new-1', status: 'completed' } })
    await waitFor(() => (f.frames.filter(frame => frame.type === 'response.create').length > createsAfterFirst ? true : undefined))
    f.send({ type: 'response.created', response: { id: 'resp-new-2' } })
    f.send({ type: 'response.done', response: { id: 'resp-new-2', status: 'completed' } })
    await new Promise(resolve => setTimeout(resolve, 15))

    // Scenario B: cancelSpeech() called AFTER response.create BEFORE response.created arrives, then resp-late arrives
    // and sends PCM 750ms later -> client must cancel resp-late and suppress its late PCM.
    const createsBeforeLate = f.frames.filter(frame => frame.type === 'response.create').length
    await session.send({
      type: 'delegation.context.append',
      delegation_item_id: 'del-late-cancel',
      channel: 'speakable',
      content: [{ type: 'input_text', text: 'Soon cancelled answer.' }],
    })
    await waitFor(() => (f.frames.filter(frame => frame.type === 'response.create').length > createsBeforeLate ? true : undefined))
    await session.cancelSpeech()
    const cancelsBeforeLateCreated = f.frames.filter(frame => frame.type === 'response.cancel').length
    f.send({ type: 'response.created', response: { id: 'resp-late' } })
    await waitFor(() => {
      const cancels = f.frames.filter(frame => frame.type === 'response.cancel')
      return cancels.length > cancelsBeforeLateCreated ? cancels : undefined
    })
    f.send({
      type: 'response.audio.delta',
      response_id: 'resp-late',
      delta: Buffer.from([55, 66, 77, 88]).toString('base64'),
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(audio.filter(item => item.responseId === 'resp-late')).toHaveLength(0)

    await session.close()
  })

  it('closes the socket when the abort signal fires', async () => {
    const f = await fixture()
    const abort = new AbortController()
    const { session } = await startSession(f, { signal: abort.signal })
    await session.connect()
    const connection = await f.waitForConnection()
    abort.abort()
    await waitFor(() => (connection.readyState === WebSocket.CLOSED ? true : undefined))
  })

  it('recovers WS Skydive tool names via output_item.added, guards finished responses, preserves speechItemId after transcript.done, and rejects unhandled tools', async () => {
    const f = await fixture()
    const provider = new AliyunVoiceProvider(envFor(f.url), { allowLoopback: true })
    const toolCalls: Array<{ callId: string; name: string; args: string; speechItemId?: string }> = []
    const endCalls: string[] = []
    const errors: string[] = []
    const session = await provider.start({
      sessionId: 'session-ws-tools',
      realtimeSessionId: 'rt-ws-tools',
      voice: 'Cherry',
      instructions: 'Skydive',
      skydive: true,
      signal: new AbortController().signal,
    }, {
      onEvent: (ev) => { if (ev.type === 'error') errors.push(ev.message) },
      onClose: () => {},
      onEndCallRequested: (callId) => { endCalls.push(callId) },
      onSkydiveToolCall: async (call) => {
        toolCalls.push(call)
        return call.callId === 'fc-continue'
          ? { output: '{"status":"denied","message":"blocked"}', continue: true }
          : { output: '{"status":"done"}', continue: false }
      },
    })
    await session.connect()
    await waitFor(() => f.frames.find(frame => frame.type === 'session.update'))

    // 1. User speech -> audio_transcript.done before function_call_arguments.done (name omitted, recovered from output_item.added).
    f.send({ type: 'input_audio_buffer.speech_started', item_id: 'u-ws-1' })
    f.send({ type: 'input_audio_buffer.speech_stopped', item_id: 'u-ws-1' })
    f.send({ type: 'response.created', response: { id: 'resp-ws-1' } })
    f.send({ type: 'response.audio_transcript.done', response_id: 'resp-ws-1', transcript: '好的' })
    f.send({
      type: 'response.output_item.added',
      response_id: 'resp-ws-1',
      item: { id: 'oi-1', type: 'function_call', call_id: 'fc-ws-1', name: 'desktop_quick_action' },
    })
    f.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-ws-1',
      item_id: 'oi-1',
      call_id: 'fc-ws-1',
      arguments: '{"action":"key","key":"ArrowUp"}',
    })
    await waitFor(() => (toolCalls.length === 1 ? true : undefined))
    expect(toolCalls[0]).toMatchObject({
      callId: 'fc-ws-1',
      name: 'desktop_quick_action',
      args: '{"action":"key","key":"ArrowUp"}',
      speechItemId: 'u-ws-1',
      responseId: 'resp-ws-1',
    })
    expect((toolCalls[0] as { signal?: AbortSignal }).signal).toBeInstanceOf(AbortSignal)

    // 2. Unhandled Skydive tool flushes as rejected/unhandled_tool (never fake accepted).
    f.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-ws-1',
      call_id: 'fc-unknown',
      name: 'nonexistent_tool',
      arguments: '{}',
    })
    f.send({ type: 'response.done', response: { id: 'resp-ws-1', status: 'completed' } })
    const unknownOut = await waitFor(() => f.frames.find(
      frame => frame.type === 'conversation.item.create'
        && (frame.item as Record<string, unknown> | undefined)?.call_id === 'fc-unknown',
    ))
    expect((unknownOut.item as Record<string, unknown>).output).toBe('{"status":"rejected","reason":"unhandled_tool"}')

    // 3. Late tool call & late voice_end_call on finished resp-ws-1 are dropped completely.
    f.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-ws-1',
      call_id: 'fc-late-act',
      name: 'desktop_quick_action',
      arguments: '{"action":"key","key":"ArrowDown"}',
    })
    f.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-ws-1',
      call_id: 'fc-late-end',
      name: 'voice_end_call',
      arguments: '{}',
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(toolCalls).toHaveLength(1)
    expect(endCalls).toEqual([])

    // 4. continue:true queues behind active resp-ws-2 (no premature response.create) and flushes on response.done with 0 fatal errors.
    f.send({ type: 'input_audio_buffer.speech_started', item_id: 'u-ws-2' })
    f.send({ type: 'input_audio_buffer.speech_stopped', item_id: 'u-ws-2' })
    f.send({ type: 'response.created', response: { id: 'resp-ws-2' } })
    const createsBefore = f.frames.filter(frame => frame.type === 'response.create').length
    f.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-ws-2',
      call_id: 'fc-continue',
      name: 'desktop_quick_action',
      arguments: '{"action":"key","key":"Enter"}',
    })
    await waitFor(() => f.frames.find(
      frame => frame.type === 'conversation.item.create'
        && (frame.item as Record<string, unknown> | undefined)?.call_id === 'fc-continue',
    ))
    expect(f.frames.filter(frame => frame.type === 'response.create').length).toBe(createsBefore)
    f.send({ type: 'response.done', response: { id: 'resp-ws-2', status: 'completed' } })
    await waitFor(() => (f.frames.filter(frame => frame.type === 'response.create').length > createsBefore ? true : undefined))
    expect(errors).toEqual([])
    await session.close()
  })

  it('aborts in-flight Skydive tool signal on cloud cancelled response.done without emitting stale output, while keeping completed responses live', async () => {
    const f = await fixture()
    const provider = new AliyunVoiceProvider(envFor(f.url), { allowLoopback: true })
    const gates = new Map<string, PromiseWithResolvers<{ output: string; continue: boolean }>>()
    const seenSignals = new Map<string, AbortSignal | undefined>()
    const session = await provider.start({
      sessionId: 'session-ws-abort',
      realtimeSessionId: 'rt-ws-abort',
      voice: 'Cherry',
      instructions: 'Skydive',
      skydive: true,
      signal: new AbortController().signal,
    }, {
      onEvent: () => {},
      onClose: () => {},
      onSkydiveToolCall: (call) => {
        seenSignals.set(call.callId, call.signal)
        const gate = Promise.withResolvers<{ output: string; continue: boolean }>()
        gates.set(call.callId, gate)
        return gate.promise
      },
    })
    await session.connect()
    await waitFor(() => f.frames.find(frame => frame.type === 'session.update'))

    // 1. Cloud cancels resp-abort while tool call is still awaiting ASR final -> signal aborts & no output frame sent.
    f.send({ type: 'input_audio_buffer.speech_started', item_id: 'u-ab-1' })
    f.send({ type: 'input_audio_buffer.speech_stopped', item_id: 'u-ab-1' })
    f.send({ type: 'response.created', response: { id: 'resp-abort' } })
    f.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-abort',
      call_id: 'fc-abort',
      name: 'desktop_quick_action',
      arguments: '{"action":"key","key":"PageDown"}',
    })
    await waitFor(() => (seenSignals.has('fc-abort') ? true : undefined))
    expect(seenSignals.get('fc-abort')?.aborted).toBe(false)
    f.send({ type: 'response.done', response: { id: 'resp-abort', status: 'cancelled' } })
    await waitFor(() => (seenSignals.get('fc-abort')?.aborted ? true : undefined))
    gates.get('fc-abort')?.resolve({ output: '{"status":"input_sent"}', continue: false })
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(f.frames.some(
      frame => frame.type === 'conversation.item.create'
        && (frame.item as Record<string, unknown> | undefined)?.call_id === 'fc-abort',
    )).toBe(false)

    // 2. Normal response.done(status:'completed') does NOT abort an in-flight tool call.
    f.send({ type: 'input_audio_buffer.speech_started', item_id: 'u-ok-2' })
    f.send({ type: 'input_audio_buffer.speech_stopped', item_id: 'u-ok-2' })
    f.send({ type: 'response.created', response: { id: 'resp-ok' } })
    f.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-ok',
      call_id: 'fc-ok',
      name: 'desktop_quick_action',
      arguments: '{"action":"key","key":"ArrowUp"}',
    })
    await waitFor(() => (seenSignals.has('fc-ok') ? true : undefined))
    f.send({ type: 'response.done', response: { id: 'resp-ok', status: 'completed' } })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(seenSignals.get('fc-ok')?.aborted).toBe(false)
    gates.get('fc-ok')?.resolve({ output: '{"status":"input_sent"}', continue: false })
    await waitFor(() => f.frames.find(
      frame => frame.type === 'conversation.item.create'
        && (frame.item as Record<string, unknown> | undefined)?.call_id === 'fc-ok',
    ))

    // 3. cancelSpeech() aborts ALL in-flight Skydive tools across concurrent responses AND '__unbound__'.
    f.send({ type: 'input_audio_buffer.speech_started', item_id: 'u-multi' })
    f.send({ type: 'input_audio_buffer.speech_stopped', item_id: 'u-multi' })
    // Emit an unbound function call before response.created arrives.
    f.send({
      type: 'response.function_call_arguments.done',
      call_id: 'fc-unbound',
      name: 'desktop_quick_action',
      arguments: '{"action":"key","key":"ArrowUp"}',
    })
    f.send({ type: 'response.created', response: { id: 'resp-c1' } })
    f.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-c1',
      call_id: 'fc-c1',
      name: 'desktop_quick_action',
      arguments: '{"action":"key","key":"ArrowDown"}',
    })
    f.send({ type: 'response.created', response: { id: 'resp-c2' } })
    f.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-c2',
      call_id: 'fc-c2',
      name: 'desktop_quick_action',
      arguments: '{"action":"key","key":"ArrowLeft"}',
    })
    await waitFor(() => (seenSignals.has('fc-unbound') && seenSignals.has('fc-c1') && seenSignals.has('fc-c2') ? true : undefined))
    await session.cancelSpeech()
    expect(seenSignals.get('fc-unbound')?.aborted).toBe(true)
    expect(seenSignals.get('fc-c1')?.aborted).toBe(true)
    expect(seenSignals.get('fc-c2')?.aborted).toBe(true)
    f.send({ type: 'response.done', response: { id: 'resp-c1', status: 'cancelled' } })
    f.send({ type: 'response.done', response: { id: 'resp-c2', status: 'cancelled' } })

    // 4. Cancelled response.done with explicit responseId also aborts any residual '__unbound__' tool call.
    f.send({ type: 'input_audio_buffer.speech_started', item_id: 'u-unb-2' })
    f.send({ type: 'input_audio_buffer.speech_stopped', item_id: 'u-unb-2' })
    f.send({
      type: 'response.function_call_arguments.done',
      call_id: 'fc-unbound-2',
      name: 'desktop_quick_action',
      arguments: '{"action":"key","key":"ArrowRight"}',
    })
    await waitFor(() => (seenSignals.has('fc-unbound-2') ? true : undefined))
    f.send({ type: 'response.created', response: { id: 'resp-unb-cancel' } })
    f.send({ type: 'response.done', response: { id: 'resp-unb-cancel', status: 'cancelled' } })
    await waitFor(() => (seenSignals.get('fc-unbound-2')?.aborted ? true : undefined))

    // 5. Raw VAD speech_started (audio barge-in) must NOT abort an in-flight Skydive tool call when cloud acknowledges response.cancel.
    f.send({ type: 'input_audio_buffer.speech_started', item_id: 'u-barge-1' })
    f.send({ type: 'input_audio_buffer.speech_stopped', item_id: 'u-barge-1' })
    f.send({ type: 'response.created', response: { id: 'resp-barge' } })
    f.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-barge',
      call_id: 'fc-barge',
      name: 'desktop_quick_action',
      arguments: '{"action":"open","name":"微信"}',
    })
    await waitFor(() => (seenSignals.has('fc-barge') ? true : undefined))
    // Simulate a cough / ambient noise triggering raw VAD speech_started before resp-barge finishes.
    f.send({ type: 'input_audio_buffer.speech_started', item_id: 'u-cough' })
    f.send({ type: 'response.done', response: { id: 'resp-barge', status: 'cancelled' } })
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(seenSignals.get('fc-barge')?.aborted).toBe(false)
    gates.get('fc-barge')?.resolve({ output: '{"status":"verified"}', continue: false })
    await waitFor(() => f.frames.find(
      frame => frame.type === 'conversation.item.create'
        && (frame.item as Record<string, unknown> | undefined)?.call_id === 'fc-barge',
    ))

    // 6. Explicit cancelSpeech() for an unsolicited response must NOT collateral-abort a prior completed response's running tool.
    f.send({ type: 'input_audio_buffer.speech_stopped', item_id: 'u-cough' })
    f.send({ type: 'response.created', response: { id: 'resp-done-ok' } })
    f.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-done-ok',
      call_id: 'fc-done-ok',
      name: 'desktop_quick_action',
      arguments: '{"action":"open","name":"记事本"}',
    })
    await waitFor(() => (seenSignals.has('fc-done-ok') ? true : undefined))
    f.send({ type: 'response.done', response: { id: 'resp-done-ok', status: 'completed' } })
    f.send({ type: 'response.created', response: { id: 'resp-extra' } })
    f.send({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-extra',
      call_id: 'fc-extra',
      name: 'desktop_quick_action',
      arguments: '{"action":"key","key":"ArrowDown"}',
    })
    await waitFor(() => (seenSignals.has('fc-extra') ? true : undefined))
    await session.cancelSpeech()
    expect(seenSignals.get('fc-extra')?.aborted).toBe(true)
    expect(seenSignals.get('fc-done-ok')?.aborted).toBe(false)
    gates.get('fc-done-ok')?.resolve({ output: '{"status":"verified"}', continue: false })
    await session.close()
  })
})
