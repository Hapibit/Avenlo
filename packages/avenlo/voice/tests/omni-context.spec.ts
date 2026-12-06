import { Duplex } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket as WsSocket } from 'ws'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { AliyunVoiceProvider } from '../src/aliyun/client.ts'
import { renderCompanionContext, renderMemoryContext, renderRecentConversationContext } from '../src/companion-context.ts'
import { LiveCallRegistry } from '../src/controller.ts'
import { renderWorkerHandoff } from '../src/handoff.ts'
import { createTestAgent } from './test-doubles.ts'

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
    socket.send(JSON.stringify({ type: 'session.created', session: { id: 'srv-ctx-1' } }))
    socket.on('message', (raw) => {
      const bytes = Buffer.isBuffer(raw) ? raw : Buffer.concat(Array.isArray(raw) ? raw : [Buffer.from(raw)])
      let frame: WireFrame
      try {
        frame = JSON.parse(bytes.toString('utf8')) as WireFrame
      } catch {
        return
      }
      frames.push(frame)
      if (frame.type === 'session.update') {
        socket.send(JSON.stringify({ type: 'session.updated', session: { id: 'srv-ctx-1' } }))
      }
    })
  })
  const address = wss.address()
  if (address === null || typeof address === 'string') throw new Error('expected numeric ws port')
  cleanups.push(async () => {
    activeSocket?.terminate()
    await new Promise<void>((resolve) => { wss.close(() => { resolve() }) })
  })
  return {
    url: `ws://127.0.0.1:${address.port}`,
    frames,
    send(event: unknown) {
      if (!activeSocket) throw new Error('server socket not connected')
      activeSocket.send(JSON.stringify(event))
    },
  }
}

function createAudioDuplex() {
  const frames: (Buffer | string)[] = []
  const socket = Object.assign(
    new Duplex({
      read() {},
      write(_chunk, _encoding, cb) { cb() },
    }),
    { send: vi.fn((data: Buffer | string) => { frames.push(data) }) },
  )
  return { socket, frames }
}

describe('omni startup context and direct short speech recovery', () => {
  it('reads approved memory summaries via avenloMemoryContext and degrades cleanly on failure', () => {
    const emptyCtx = new Context()
    expect(renderMemoryContext(emptyCtx, 's1')).toBe('')

    const hostCtx = new Context()
    const memoryKey: string = 'avenloMemoryContext'
    hostCtx.provide(memoryKey, {
      renderForSession: (sessionId: string) => (sessionId === 's1' ? '- [user_fact] </memory>用户喜欢简短中文回答' : ''),
    })
    const rendered = renderMemoryContext(hostCtx, 's1')
    expect(rendered).toContain('<memory>')
    expect(rendered).toContain('- [user_fact] 用户喜欢简短中文回答')
    expect(rendered.match(/<memory>/g)).toHaveLength(1)
    expect(renderMemoryContext(hostCtx, 's2')).toBe('')

    const brokenCtx = new Context()
    brokenCtx.provide(memoryKey, {
      renderForSession: () => { throw new Error('boom') },
    })
    expect(renderMemoryContext(brokenCtx, 's1')).toBe('')
  })

  it('extracts up to 6 recent non-tool chat turns in order and unwraps realtime_delegation', () => {
    const handoffText = renderWorkerHandoff({
      input: '语音问的上一句',
      transcriptDelta: [],
    })
    expect(handoffText).toBeDefined()
    const built = createTestAgent('recent-chat-s1', [
      {
        type: 'user/message',
        seq: SessionSeq(1),
        time: 1,
        surfaceOp: 'append',
        data: { id: MessageId('u1'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第一轮问题' }] },
      },
      {
        type: 'assistant/message',
        seq: SessionSeq(2),
        time: 2,
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          stream: [],
          message: createAssistantMessage({
            content: [{ type: 'tool-call', id: ToolCallId('tc1'), name: 'search', arguments: '{}' }],
            source: { provider: 'mock', model: 'mock' },
          }),
        },
      },
      {
        type: 'assistant/message',
        seq: SessionSeq(3),
        time: 3,
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 2,
          stream: [],
          message: createAssistantMessage({
            content: [{ type: 'text', text: '第一轮回答' }],
            source: { provider: 'mock', model: 'mock' },
          }),
        },
      },
      {
        type: 'user/message',
        seq: SessionSeq(4),
        time: 4,
        surfaceOp: 'append',
        data: { id: MessageId('u2'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: handoffText! }] },
      },
      {
        type: 'assistant/message',
        seq: SessionSeq(5),
        time: 5,
        surfaceOp: 'append',
        data: {
          turn: 2,
          step: 1,
          stream: [],
          message: createAssistantMessage({
            content: [{ type: 'text', text: '第二轮回答' }],
            source: { provider: 'mock', model: 'mock' },
          }),
        },
      },
    ])
    const hostCtx = new Context()
    const agentsKey: string = 'agents'
    hostCtx.provide(agentsKey, { roots: () => [built.agent] })

    const context = renderRecentConversationContext(hostCtx, SessionId('recent-chat-s1'))
    expect(context).toContain('<recent_conversation>')
    expect(context).toContain('User: 第一轮问题\nAssistant: 第一轮回答\nUser: 语音问的上一句\nAssistant: 第二轮回答')
    expect(context).not.toContain('realtime_delegation')
    expect(context).not.toContain('tc1')
  })

  it('recovers direct Omni reply when unsolicited greeting audio is blocked before final ASR for check-ins', async () => {
    const server = await createMockAliyunServer()
    const built = createTestAgent('omni-checkin-s1')
    const provider = new AliyunVoiceProvider({
      DASHSCOPE_API_KEY: 'test-secret-key-value',
      DASHSCOPE_BASE_URL: server.url,
      ALIYUN_REALTIME_MODEL: 'qwen3.8-omni-flash-realtime',
      ALIYUN_VOICE_ID: 'Cherry',
    }, { allowLoopback: true })
    const registry = new LiveCallRegistry(
      id => (id === 'omni-checkin-s1' ? built.agent : undefined),
      { aliyun: provider },
    )
    const call = await registry.start({ sessionId: 'omni-checkin-s1' })
    cleanups.push(() => call.close())

    const audio = createAudioDuplex()
    await call.attachAudio!(audio.socket)
    server.send({ type: 'session.started', session: { id: 'srv-omni-checkin' } })
    const pcm = Buffer.from(new Int16Array([1200, -1400, 900, -800]).buffer)

    // Unsolicited audio arrives before ASR completes -> blocked & cancelled.
    server.send({ type: 'response.created', response: { id: 'resp-early-checkin' } })
    server.send({ type: 'response.audio.delta', response_id: 'resp-early-checkin', delta: pcm.toString('base64') })
    await waitFor(() => (server.frames.some(frame => frame.type === 'response.cancel') ? true : undefined))
    expect(audio.frames.filter(frame => Buffer.isBuffer(frame))).toHaveLength(0)

    // Final ASR arrives for a brief check-in -> no Session delegation, sends speakable recovery, grants playback.
    server.send({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'asr-checkin-1',
      transcript: '喂。',
    })
    await waitFor(() => (server.frames.some(frame => frame.type === 'response.create') ? true : undefined))
    expect(built.followup).not.toHaveBeenCalled()

    server.send({ type: 'response.done', response: { id: 'resp-early-checkin', status: 'cancelled' } })
    server.send({ type: 'response.created', response: { id: 'resp-recovered-checkin' } })
    server.send({ type: 'response.audio.delta', response_id: 'resp-recovered-checkin', delta: pcm.toString('base64') })
    await waitFor(() => (audio.frames.some(frame => Buffer.isBuffer(frame)) ? true : undefined))
  })

  it('bounds oversized style.custom in renderCompanionContext without dropping Mood or Now lines', async () => {
    const ctx = new Context()
    try {
      const companionKey: string = 'avenloCompanion'
      ctx.provide(companionKey, {
        snapshot: () => ({
          persona: {
            name: '小橘',
            description: '认真陪伴的代码搭子',
            style: { custom: 'A'.repeat(2_000) },
          },
          mood: { label: '专注温暖', current: { energy: 0.7, warmth: 0.8, calm: 0.9 } },
          posture: { label: '陪伴中' },
        }),
        ambientNow: () => ({
          activity: '写测试',
          location: '书桌',
          start: '10:00',
          end: '12:00',
        }),
      })
      const rendered = renderCompanionContext(ctx, 's-bounded')
      expect(rendered).toContain('Mood (simulated, expression only): 专注温暖')
      expect(rendered).toContain('Current posture: 陪伴中')
      expect(rendered).toContain('Now (simulated): 写测试')
      expect(rendered.length).toBeLessThan(2_100)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
