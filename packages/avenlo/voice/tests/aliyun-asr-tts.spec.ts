import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { ASR_RECONNECT_DELAYS_MS, createAliyunAsr, parseEvent } from '../src/aliyun/asr.js'
import { ASR_RECONNECT_STABLE_MS } from '../src/asr-reconnect-policy.js'
import { createAliyunTts } from '../src/aliyun/tts.js'
class Socket extends EventEmitter {
  sent: (string | Buffer)[] = []
  send(data: string | Buffer) { this.sent.push(data) }
  close() { this.emit('close') }
}

function taskId(socket: Socket): string {
  const command = socket.sent[0]
  if (typeof command !== 'string') throw new Error('missing inference command')
  const id = parseEvent(Buffer.from(command)).header?.task_id
  if (id === undefined) throw new Error('missing task identity')
  return id
}

function action(frame: string | Buffer): string | undefined {
  const decoded: unknown = JSON.parse(frame.toString())
  if (typeof decoded !== 'object' || decoded === null || !('header' in decoded)) return undefined
  const header = decoded.header
  return typeof header === 'object' && header !== null && 'action' in header && typeof header.action === 'string'
    ? header.action
    : undefined
}

function requireSocket(list: readonly Socket[], idx: number): Socket {
  const socket = list[idx]
  if (socket === undefined) throw new Error(`expected socket at index ${String(idx)}`)
  return socket
}

it('delivers final ASR text and suppresses late results', () => {
  const socket = new Socket()
  const onFinal = vi.fn<(text: string, segmentId?: string) => void>()
  const onError = vi.fn<(error: Error) => void>()
  const asr = createAliyunAsr({ apiKey: 'test', baseUrl: 'https://dashscope.aliyuncs.com', onFinal, onError, socketFactory: () => socket })
  socket.emit('open'); const id = taskId(socket)
  socket.emit('message', Buffer.from(JSON.stringify({ header: { event: 'task-started', task_id: id } })), false)
  asr.appendPcm(Buffer.from([1, 2])); asr.finish()
  const result = { header: { event: 'result-generated', task_id: id }, payload: { output: { sentence: { sentence_id: 1, text: '你好', sentence_end: true } } } }
  socket.emit('message', Buffer.from(JSON.stringify(result)), false)
  expect(onFinal.mock.calls.map(([text]) => text)).toEqual(['你好'])
  void asr.close(); socket.emit('message', Buffer.from(JSON.stringify(result)), false); expect(onFinal).toHaveBeenCalledTimes(1)
})
it('waits for TTS started, emits audio and drops late frames', () => {
  const socket = new Socket(); const onAudio = vi.fn(); const onError = vi.fn<(error: Error) => void>()
  const tts = createAliyunTts({ apiKey: 'test', baseUrl: 'https://dashscope.aliyuncs.com', voice: 'custom', onAudio, onError, socketFactory: () => socket })
  socket.emit('open'); const id = taskId(socket)
  tts.speak('你好'); tts.finish(); expect(socket.sent).toHaveLength(1)
  socket.emit('message', Buffer.from(JSON.stringify({ header: { event: 'task-started', task_id: id } })), false)
  expect(socket.sent.map(action)).toEqual(['run-task', 'continue-task', 'finish-task'])
  socket.emit('message', Buffer.from([1, 2]), true); expect(onAudio).toHaveBeenCalledWith(Buffer.from([1, 2]))
  void tts.close(); socket.emit('message', Buffer.from([3]), true); expect(onAudio).toHaveBeenCalledTimes(1)
})
it('ignores interim and heartbeat, and reports task failure once', () => {
  const socket = new Socket(); const onFinal = vi.fn(); const onError = vi.fn<(error: Error) => void>()
  createAliyunAsr({ apiKey: 'test', baseUrl: 'https://dashscope.aliyuncs.com', onFinal, onError, socketFactory: () => socket })
  socket.emit('open'); const id = taskId(socket)
  for (const sentence of [{ text: 'partial', sentence_end: false }, { text: 'heartbeat', sentence_end: true, heartbeat: true }]) {
    socket.emit('message', Buffer.from(JSON.stringify({ header: { event: 'result-generated', task_id: id }, payload: { output: { sentence } } })), false)
  }
  expect(onFinal).not.toHaveBeenCalled()
  socket.emit('message', Buffer.from(JSON.stringify({ header: { event: 'task-failed', task_id: id, error_code: 'bad', error_message: 'failed' } })), false)
  expect(onError).toHaveBeenCalledTimes(1); expect(onError.mock.calls[0]?.[0].message).toContain('task failed')
})
it('does not accept another task id and reports unexpected close', () => {
  const socket = new Socket(); const onAudio = vi.fn(); const onError = vi.fn<(error: Error) => void>()
  createAliyunTts({ apiKey: 'test', baseUrl: 'https://dashscope.aliyuncs.com', voice: 'voice', onAudio, onError, socketFactory: () => socket })
  socket.emit('open'); socket.emit('message', Buffer.from(JSON.stringify({ header: { event: 'task-started', task_id: 'old' } })), false)
  socket.emit('message', Buffer.from([1]), true); expect(onAudio).not.toHaveBeenCalled()
  socket.emit('close'); expect(onError).toHaveBeenCalledTimes(1)
})
it('rejects untrusted endpoints before sending credentials', () => {
  for (const baseUrl of ['https://evil.example', 'https://dashscope.aliyuncs.com.evil.example', 'https://user@dashscope.aliyuncs.com', 'http://dashscope.aliyuncs.com', 'https://dashscope.aliyuncs.com/other']) {
    const factory = vi.fn(() => new Socket())
    expect(() => createAliyunAsr({ apiKey: 'test', baseUrl, onFinal: vi.fn(), onError: vi.fn(), socketFactory: factory })).toThrow()
    expect(factory).not.toHaveBeenCalled()
  }
})
it('waits for physical close after task failure and sanitizes service error', async () => {
  class SlowSocket extends Socket { override close() {} }
  const socket = new SlowSocket(); const onError = vi.fn<(error: Error) => void>()
  const asr = createAliyunAsr({ apiKey: 'test', baseUrl: 'https://dashscope.aliyuncs.com', onFinal: vi.fn(), onError, socketFactory: () => socket })
  socket.emit('open'); const id = taskId(socket)
  socket.emit('message', Buffer.from(JSON.stringify({ header: { event: 'task-failed', task_id: id, error_message: 'SECRET' } })), false)
  let done = false; const closing = asr.close().then(() => { done = true }); await Promise.resolve(); expect(done).toBe(false)
  expect(onError.mock.calls[0]?.[0].message).not.toContain('SECRET')
  socket.emit('close'); await closing; expect(done).toBe(true)
})
it('emits recognized sentence start once and deduplicates final sentence', () => {
  const socket = new Socket(); const onFinal = vi.fn(); const onSpeechStart = vi.fn()
  const asr = createAliyunAsr({ apiKey: 'test', baseUrl: 'https://dashscope.aliyuncs.com', onFinal, onSpeechStart, onError: vi.fn(), socketFactory: () => socket })
  socket.emit('open'); const id = taskId(socket)
  const send = (sentence: object) => socket.emit('message', Buffer.from(JSON.stringify({ header: { event: 'result-generated', task_id: id }, payload: { output: { sentence } } })), false)
  send({ sentence_id: 1, sentence_begin: true, sentence_end: false }); send({ sentence_id: 1, sentence_begin: true, sentence_end: false })
  send({ sentence_id: 1, text: '你好', sentence_end: true }); send({ sentence_id: 1, text: '你好', sentence_end: true })
  expect(onSpeechStart).toHaveBeenCalledTimes(1)
  expect(onFinal).toHaveBeenCalledWith('你好', onSpeechStart.mock.calls[0]?.[0])
  void asr.close()
})
it('reports startup timeout without leaking socket errors', () => {
  vi.useFakeTimers()
  try {
    const socket = new Socket(); const onError = vi.fn<(error: Error) => void>()
    createAliyunTts({ apiKey: 'test', baseUrl: 'https://dashscope.aliyuncs.com', voice: 'voice', onAudio: vi.fn(), onError, socketFactory: () => socket })
    vi.advanceTimersByTime(10000); expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'Aliyun TTS startup timed out' }))
  } finally { vi.useRealTimers() }
})
it('normalizes official realtime endpoints without forwarding their model parameter', () => {
  const factory = vi.fn((_url: string, _headers: Record<string, string>) => new Socket())
  const asr = createAliyunAsr({ apiKey: 'test', baseUrl: 'wss://workspace-1.cn-beijing.maas.aliyuncs.com:443/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime', onFinal: vi.fn(), onError: vi.fn(), socketFactory: factory })
  expect(factory.mock.calls[0]?.[0]).toBe('wss://workspace-1.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference')
  void asr.close()
})

it('uses a validated workspace header on the regional shared inference origin when supplied', async () => {
  const factory = vi.fn((_url: string, _headers: Record<string, string>) => new Socket())
  const tts = createAliyunTts({
    apiKey: 'synthetic', baseUrl: 'https://dashscope-intl.aliyuncs.com', workspaceId: 'workspace-1', voice: 'voice',
    onAudio: vi.fn(), onError: vi.fn(), socketFactory: factory,
  })
  try {
    expect(factory).toHaveBeenCalledWith('wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference', {
      Authorization: 'Bearer synthetic', 'X-DashScope-WorkSpace': 'workspace-1',
    })
  } finally {
    await tts.close()
  }
})
it('rejects unsafe or ambiguous realtime addresses before creating a socket', () => {
  for (const baseUrl of [
    'wss://dashscope.aliyuncs.com:444/api-ws/v1/realtime?model=x',
    'wss://user:pass@dashscope.aliyuncs.com/api-ws/v1/realtime?model=x',
    'wss://dashscope.aliyuncs.com.evil.test/api-ws/v1/realtime?model=x',
    'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=x&extra=y',
    'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=x&model=y',
    'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=',
    'wss://dashscope.aliyuncs.com/api-ws/v1/inference?model=x',
    'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=x#fragment',
  ]) {
    const factory = vi.fn(() => new Socket())
    expect(() => createAliyunAsr({ apiKey: 'test', baseUrl, onFinal: vi.fn(), onError: vi.fn(), socketFactory: factory })).toThrow()
    expect(factory).not.toHaveBeenCalled()
  }
})

it('reconnects unexpected ASR drops with bounded backoff (250ms, 1000ms, 3000ms) and logs stage=asr_reconnected', async () => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0)
  const logs: string[] = []
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(item => String(item)).join(' '))
  })
  try {
    const created: Socket[] = []
    const onReady = vi.fn()
    const onReconnected = vi.fn<(attempt: number) => void>()
    const onFinal = vi.fn<(text: string, segmentId: string) => void>()
    const onError = vi.fn<(error: Error) => void>()
    const asr = createAliyunAsr({
      apiKey: 'test',
      baseUrl: 'https://dashscope.aliyuncs.com',
      reconnectDelaysMs: ASR_RECONNECT_DELAYS_MS,
      onReady,
      onReconnected,
      onFinal,
      onError,
      socketFactory: () => {
        const s = new Socket()
        created.push(s)
        return s
      },
    })

    // Initial connection becomes ready.
    const first = created[0]
    if (!first) throw new Error('expected initial socket')
    first.emit('open')
    const id1 = taskId(first)
    first.emit('message', Buffer.from(JSON.stringify({ header: { event: 'task-started', task_id: id1 } })), false)
    expect(onReady).toHaveBeenCalledTimes(1)

    // Unexpected close #1 -> waits 250ms -> attempt 1 fails -> waits 1000ms -> attempt 2 recovers!
    first.emit('close')
    expect(onError).not.toHaveBeenCalled()
    // Audio frames during reconnect window are safely dropped instead of throwing.
    expect(() => { asr.appendPcm(Buffer.from([1, 2])) }).not.toThrow()

    await vi.advanceTimersByTimeAsync(249)
    expect(created).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(created).toHaveLength(2)

    // Attempt 1 fails before task-started -> schedules attempt 2 at 1000ms.
    created[1]?.emit('close')
    await vi.advanceTimersByTimeAsync(999)
    expect(created).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(created).toHaveLength(3)

    const third = created[2]
    if (!third) throw new Error('expected third socket')
    third.emit('open')
    const id3 = taskId(third)
    third.emit('message', Buffer.from(JSON.stringify({ header: { event: 'task-started', task_id: id3 } })), false)
    expect(onReconnected).toHaveBeenCalledWith(2)
    expect(logs.some(line => line.includes('stage=asr_reconnected') && line.includes('attempt=2'))).toBe(true)

    third.emit('message', Buffer.from(JSON.stringify({
      header: { event: 'result-generated', task_id: id3 },
      payload: { output: { sentence: { sentence_id: 1, text: '重连后继续识别', sentence_end: true } } },
    })), false)
    expect(onFinal).toHaveBeenCalledWith('重连后继续识别', `${id3}:1`)

    // Stay healthy across the 10s stability window so the retry budget resets cleanly.
    await vi.advanceTimersByTimeAsync(ASR_RECONNECT_STABLE_MS)

    // Exhaust all 3 retries (250ms, 1000ms, 3000ms) -> settles terminal onError once.
    third.emit('close')
    await vi.advanceTimersByTimeAsync(250)
    created[3]?.emit('close')
    await vi.advanceTimersByTimeAsync(1_000)
    created[4]?.emit('close')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(onError).not.toHaveBeenCalled()
    created[5]?.emit('close')
    expect(onError).toHaveBeenCalledTimes(1)

    await asr.close()
  } finally {
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})

it('prevents flapping ASR reconnect storms (<10s stability window), applies jitter, and fails fast on fatal auth errors', async () => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.8)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    // 1. Flapping socket (ready -> immediate close < 10s) must exhaust the 3-attempt budget instead of looping forever.
    const created: Socket[] = []
    const onError = vi.fn<(error: Error) => void>()
    const asr = createAliyunAsr({
      apiKey: 'test',
      baseUrl: 'https://dashscope.aliyuncs.com',
      reconnectDelaysMs: ASR_RECONNECT_DELAYS_MS,
      onFinal: () => {},
      onError,
      socketFactory: () => {
        const s = new Socket()
        created.push(s)
        return s
      },
    })
    const readySocket = (s: Socket): void => {
      s.emit('open')
      s.emit('message', Buffer.from(JSON.stringify({ header: { event: 'task-started', task_id: taskId(s) } })), false)
    }
    const firstSocket = requireSocket(created, 0)
    readySocket(firstSocket)
    // Drop #1: base 250 + floor(250 * 0.25 * 0.8) = 300ms (jittered!).
    firstSocket.emit('close')
    await vi.advanceTimersByTimeAsync(299)
    expect(created).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(created).toHaveLength(2)
    const secondSocket = requireSocket(created, 1)
    readySocket(secondSocket)
    // Flap after 500ms (< 10s) -> attempt stays 1 -> attempt 2 at 1200ms.
    await vi.advanceTimersByTimeAsync(500)
    secondSocket.emit('close')
    await vi.advanceTimersByTimeAsync(1_200)
    expect(created).toHaveLength(3)
    const thirdSocket = requireSocket(created, 2)
    readySocket(thirdSocket)
    // Flap after 500ms -> attempt 3 at 3600ms.
    await vi.advanceTimersByTimeAsync(500)
    thirdSocket.emit('close')
    await vi.advanceTimersByTimeAsync(3_600)
    expect(created).toHaveLength(4)
    const fourthSocket = requireSocket(created, 3)
    readySocket(fourthSocket)
    // Flap after 500ms -> budget exhausted -> immediate terminal onError, no 5th socket!
    await vi.advanceTimersByTimeAsync(500)
    fourthSocket.emit('close')
    expect(onError).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(created).toHaveLength(4)
    await asr.close()

    // 2. Fatal auth errors (InvalidApiKey / HTTP 401) fail fast with zero retries.
    const authSockets: Socket[] = []
    const authError = vi.fn<(error: Error) => void>()
    const authAsr = createAliyunAsr({
      apiKey: 'test',
      baseUrl: 'https://dashscope.aliyuncs.com',
      reconnectDelaysMs: ASR_RECONNECT_DELAYS_MS,
      onFinal: () => {},
      onError: authError,
      socketFactory: () => {
        const s = new Socket()
        authSockets.push(s)
        return s
      },
    })
    const authSocket = requireSocket(authSockets, 0)
    readySocket(authSocket)
    authSocket.emit('message', Buffer.from(JSON.stringify({
      header: { event: 'task-failed', task_id: taskId(authSocket), error_code: 'InvalidApiKey' },
    })), false)
    expect(authError).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(authSockets).toHaveLength(1)
    await authAsr.close()
  } finally {
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})

it('catches synchronous socket.send failures inside ASR open handler and triggers reconnect or onError', async () => {
  vi.useFakeTimers()
  try {
    let attempt = 0
    const created: Socket[] = []
    const onReady = vi.fn()
    const onError = vi.fn<(error: Error) => void>()

    const asr = createAliyunAsr({
      apiKey: 'test',
      baseUrl: 'https://dashscope.aliyuncs.com',
      reconnectDelaysMs: [100],
      onReady,
      onFinal: () => {},
      onError,
      socketFactory: () => {
        attempt += 1
        const s = new Socket()
        if (attempt === 1) {
          s.send = () => { throw new Error('socket send exploded on open') }
        }
        created.push(s)
        return s
      },
    })

    // Initial startup throw on open -> caught cleanly and routed to terminal onError (neverReady).
    expect(() => { created[0]?.emit('open') }).not.toThrow()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]?.[0]?.message).toContain('socket send exploded on open')
    await asr.close()
  } finally {
    vi.useRealTimers()
  }
})

it('forwards and clamps CosyVoice speech rate in run-task parameters', async () => {
  const cases: Array<[number, number]> = [[1.25, 1.25], [3.5, 2], [0.1, 0.5]]
  for (const [inputRate, expectedRate] of cases) {
    const socket = new Socket()
    const tts = createAliyunTts({
      apiKey: 'test',
      baseUrl: 'https://dashscope.aliyuncs.com',
      voice: 'longanhuan_v3',
      rate: inputRate,
      onAudio: vi.fn(),
      onError: vi.fn(),
      socketFactory: () => socket,
    })
    socket.emit('open')
    const decoded = JSON.parse(String(socket.sent[0])) as { payload: { parameters: { rate?: number } } }
    expect(decoded.payload.parameters.rate).toBe(expectedRate)
    await tts.close()
  }
})
