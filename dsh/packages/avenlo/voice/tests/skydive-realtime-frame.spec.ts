/** Exercise the real Omni transport against an in-memory socket, with no microphone or screen access. */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { AliyunVoiceProvider } from '../src/aliyun/client.ts'
import { createRealtimeFrameReader } from '../src/realtime-frame.ts'

interface Wire {
  readonly frames: { type: string; image?: string; audio?: string }[]
  bufferedAmount: number
  receive(type: string): void
  close(): void
}

const wire = vi.hoisted(() => ({ socket: undefined as Wire | undefined }))
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events')
  class Socket extends EventEmitter implements Wire {
    static readonly OPEN = 1
    static readonly CLOSED = 3
    readyState = Socket.OPEN
    bufferedAmount = 0
    readonly frames: Wire['frames'] = []
    constructor() {
      super()
      wire.socket = this
      queueMicrotask(() => { this.emit('open'); this.receive('session.created') })
    }
    receive(type: string): void {
      this.emit('message', Buffer.from(JSON.stringify({ type, session: { id: 'offline' } })))
    }
    send(raw: string): void {
      const frame = JSON.parse(raw) as Wire['frames'][number]
      this.frames.push(frame)
      if (frame.type === 'session.update') queueMicrotask(() => { this.receive('session.updated') })
    }
    close(): void {
      this.readyState = Socket.CLOSED
      this.emit('close', 1000)
    }
  }
  return { default: Socket }
})

const pcm = Buffer.from([42, 0, 45, 0])
const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)
const flush = () => new Promise<void>(resolve => setImmediate(resolve))

afterEach(() => { vi.restoreAllMocks(); wire.socket = undefined })

function camera(isLiveFrameCurrent?: (id: string, capturedAt: number, target: string) => boolean) {
  const ctx = new Context()
  const controller = new AbortController()
  let now = 100_000
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const frame = { capturedAt: now - 10, target: 'Synthetic A', pngBytes: Uint8Array.of(0x89, 0x50) }
  const peek = vi.fn((_sessionId: string, _after?: number) => frame as typeof frame | undefined)
  const encode = vi.fn(async (_bytes: Uint8Array, _limit: number): Promise<Uint8Array | undefined> => jpeg)
  const pulseService: string = 'avenloDesktopPulse'
  const attachmentService: string = 'attachments'
  ctx.provide(pulseService, { peekLiveFrame: peek, isLiveFrameCurrent })
  ctx.provide(attachmentService, { encodePreviewJpeg: encode })
  onTestFinished(() => ctx.fiber.dispose())
  const read = createRealtimeFrameReader(ctx, 'session-A', controller.signal)
  const tick = (elapsed: number) => { now += elapsed }
  const capture = (elapsed = 1) => { tick(elapsed); frame.capturedAt = now }
  return { frame, peek, encode, controller, read, tick, capture }
}

async function connect(mode: 'shared' | 'audio' | 'transcription' = 'shared') {
  const f = camera()
  const provider = new AliyunVoiceProvider({}, { transcriptionOnly: mode === 'transcription' })
  const call = await provider.startWithConfig({
    apiKey: 'in-memory-fixture', baseUrl: 'https://dashscope.aliyuncs.com', model: 'qwen3.8-omni-flash-realtime',
  }, {
    sessionId: 'session-A', realtimeSessionId: 'call-A', voice: 'Tina', instructions: 'offline',
    skydive: true, signal: f.controller.signal, ...(mode === 'audio' ? {} : { readScreenFrame: f.read }),
  }, { onEvent: vi.fn(), onClose: vi.fn() })
  onTestFinished(() => call.close())
  await call.connect()
  const socket = wire.socket
  if (!socket) throw new Error('Missing offline socket')
  const images = () => socket.frames.filter(frame => frame.type === 'input_image_buffer.append')
  return { ...f, socket, call, images }
}

it('keeps the desktop tool and pause threshold on session refresh', async () => {
  const { call, socket } = await connect('audio')
  await call.send({ type: 'session.update', session: { instructions: 'updated' } })
  const updates = socket.frames.filter(frame => frame.type === 'session.update')
  expect(updates).toHaveLength(2)
  for (const frame of updates) {
    expect(JSON.stringify(frame)).toContain('desktop_quick_action')
    expect(frame).toMatchObject({ session: {
      turn_detection: { type: 'semantic_vad_ec', threshold: 0.45, silence_duration_ms: 500 },
      tools: [
        { function: { name: 'voice_delegate_task' } },
        { function: { name: 'desktop_quick_action' } },
        { function: { name: 'voice_end_call' } },
      ],
    } })
  }
})

it.each(['', 'screen', 'screen:all', 'SCREEN:2', ' Monitor:1 ', 'display:2', '主屏幕', '桌面'])(
  'refuses display selector %s before encoding even if the frame provider returns it',
  async (target) => {
    const f = camera(() => true)
    f.frame.target = target
    f.capture()
    expect(await f.read()).toBeUndefined()
    expect(f.encode).not.toHaveBeenCalled()
  },
)

it('selects only new session frames, bounds JPEG size and rechecks the grant after encoding', async () => {
  const f = camera()
  expect(await f.read()).toBeUndefined()
  expect(f.encode).not.toHaveBeenCalled()
  f.capture()
  const encoded = await f.read()
  expect(f.peek).toHaveBeenCalledWith('session-A', 100_000)
  expect(f.encode).toHaveBeenCalledWith(f.frame.pngBytes, 190 * 1024)
  expect(encoded?.data).toBe(jpeg)
  expect(encoded?.current()).toBe(true)
  expect(await f.read()).toBeUndefined()
  f.capture()
  expect(encoded?.current()).toBe(false)
  f.encode.mockResolvedValueOnce(new Uint8Array(190 * 1024 + 1))
  expect(await f.read()).toBeUndefined()
  f.capture()
  f.encode.mockResolvedValueOnce(new Uint8Array())
  expect(await f.read()).toBeUndefined()
  f.capture()
  f.tick(2000)
  expect(await f.read()).toBeUndefined()
  expect(f.encode).toHaveBeenCalledTimes(3)
})

it('rechecks frame identity and revocation without requesting the pixel buffer again', async () => {
  const current = vi.fn(() => true)
  const f = camera(current)
  f.capture()
  const encoded = await f.read()
  expect(encoded?.current()).toBe(true)
  expect(current).toHaveBeenCalledWith('session-A', f.frame.capturedAt, f.frame.target)
  current.mockReturnValue(false)
  expect(encoded?.current()).toBe(false)
  expect(f.peek).toHaveBeenCalledTimes(1)
})

it('does not read pre-consent, same-tick or future images', async () => {
  const f = camera()
  f.capture(0)
  expect(await f.read()).toBeUndefined()
  f.frame.capturedAt = Date.now() + 500
  expect(await f.read()).toBeUndefined()
  f.capture()
  expect((await f.read())?.current()).toBe(true)
  expect(f.encode).toHaveBeenCalledTimes(1)
})

it('does not spend the one-second upload slot on an empty probe', async () => {
  const f = await connect()
  await f.call.sendAudio(pcm)
  await flush()
  expect(f.images()).toHaveLength(0)
  f.capture(120)
  await f.call.sendAudio(pcm)
  await flush()
  expect(f.images()).toHaveLength(1)
  f.capture(120)
  await f.call.sendAudio(pcm)
  await flush()
  expect(f.images()).toHaveLength(1)
})

it('limits actual image writes even when encoding consumed most of the previous second', async () => {
  const f = await connect()
  f.encode.mockImplementationOnce(async () => { f.tick(900); return jpeg })
  f.capture()
  await f.call.sendAudio(pcm)
  await flush()
  expect(f.images()).toHaveLength(1)
  f.capture(100)
  await f.call.sendAudio(pcm)
  await flush()
  expect(f.images()).toHaveLength(1)
  f.capture(900)
  await f.call.sendAudio(pcm)
  await flush()
  expect(f.images()).toHaveLength(2)
})

it('orders PCM before JPEG, sends plain base64 and limits frame rate without dropping audio', async () => {
  const f = await connect()
  f.capture()
  await flush()
  expect(f.peek).not.toHaveBeenCalled()
  await f.call.sendAudio(pcm)
  await flush()
  expect(f.socket.frames.slice(1)).toEqual([
    { type: 'input_audio_buffer.append', audio: pcm.toString('base64') },
    { type: 'input_image_buffer.append', image: Buffer.from(jpeg).toString('base64') },
  ])
  f.capture(999)
  await f.call.sendAudio(pcm)
  await flush()
  expect(f.images()).toHaveLength(1)
  f.capture()
  await f.call.sendAudio(pcm)
  await flush()
  expect(f.images()).toHaveLength(2)
  expect(f.socket.frames.filter(frame => frame.type === 'input_audio_buffer.append')).toHaveLength(3)
})

it.each(['audio', 'transcription'] as const)('never reads a screen frame in %s mode', async (mode) => {
  const f = await connect(mode)
  f.capture()
  await f.call.sendAudio(pcm)
  await flush()
  expect(f.peek).not.toHaveBeenCalled()
  expect(f.images()).toHaveLength(0)
})

it.each(['revoked', 'target', 'stale', 'speech-ended', 'muted', 'socket-closed', 'aborted', 'congested'] as const)(
  'rejects pending images at the websocket write boundary when %s',
  async (reason) => {
    const f = await connect()
    let done!: (bytes: Uint8Array) => void
    f.encode.mockImplementationOnce(() => new Promise((resolve) => { done = resolve }))
    f.capture()
    await f.call.sendAudio(pcm)
    expect(f.encode).toHaveBeenCalledTimes(1)
    switch (reason) {
      case 'revoked': f.peek.mockReturnValue(undefined); break
      case 'target': f.frame.target = 'Synthetic B'; break
      case 'stale': f.tick(2000); break
      case 'speech-ended': f.socket.receive('input_audio_buffer.speech_stopped'); break
      case 'muted':
        await f.call.discardInputAudio?.()
        expect(f.socket.frames.at(-1)?.type).toBe('input_audio_buffer.clear')
        f.socket.receive('input_audio_buffer.cleared')
        break
      case 'socket-closed': f.socket.close(); break
      case 'aborted': f.controller.abort(); break
      case 'congested': f.socket.bufferedAmount = 300 * 1024; break
    }
    done(jpeg)
    await flush()
    expect(f.images()).toHaveLength(0)
  },
)
