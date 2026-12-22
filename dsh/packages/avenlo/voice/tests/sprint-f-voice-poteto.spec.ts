/**
 * Sprint F Wave F2 (Poteto Rule 2: RED-before-GREEN) host voice regressions:
 * - P2-Voice-1b: AliyunVoiceSession preserves bounded PCM16 audio during WS reconnect and flushes on reconnect
 * - P2-Voice-3: noise / empty Skydive final ASR early return clears matching awaitingOmniFastAction instead of leaking it
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { AliyunVoiceProvider } from '../src/aliyun/client.ts'

describe('Sprint F Wave F2 Host Voice Poteto Regressions (P2-Voice-1b)', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const fn of cleanups.splice(0).reverse()) await fn()
  })

  it('P2-Voice-1b: buffers PCM16 audio sent while AliyunVoiceSession is reconnecting and flushes it after session.updated', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve) => { wss.once('listening', () => { resolve() }) })
    cleanups.push(() => new Promise<void>((resolve) => { wss.close(() => { resolve() }) }))
    const addr = wss.address()
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0

    const sockets: Array<{ close(code?: number, reason?: string): void }> = []
    const secondSocketAudio: string[] = []
    let connIndex = 0
    wss.on('connection', (ws) => {
      const idx = connIndex++
      sockets.push(ws)
      ws.send(JSON.stringify({ type: 'session.created', session: { id: `sess-rec-${String(idx)}` } }))
      ws.on('message', (raw) => {
        const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : (typeof raw === 'string' ? raw : '{}')
        const msg = JSON.parse(text) as { type?: string; audio?: string }
        if (msg.type === 'session.update') {
          ws.send(JSON.stringify({ type: 'session.updated', session: { id: `sess-rec-${String(idx)}` } }))
        } else if (msg.type === 'input_audio_buffer.append' && idx === 1 && typeof msg.audio === 'string') {
          secondSocketAudio.push(msg.audio)
        }
      })
    })

    const provider = new AliyunVoiceProvider(
      async () => ({ baseUrl: `ws://127.0.0.1:${String(port)}`, apiKey: 'sk-test', model: 'qwen-omni' }),
      { allowLoopback: true },
    )
    const session = await provider.start({
      sessionId: 'sess-rec',
      realtimeSessionId: 'rt-rec',
      voice: 'Cherry',
      instructions: 'hi',
      signal: new AbortController().signal,
    }, {
      onEvent: () => {},
      onClose: () => {},
    })
    cleanups.push(() => session.close())
    await session.connect()
    await vi.waitFor(() => { expect(sockets).toHaveLength(1) })

    // Trigger transient disconnect -> enters reconnect backoff
    sockets[0]!.close(1011, 'transient drop')
    await new Promise(resolve => setTimeout(resolve, 40))

    // Send user audio while reconnecting -> MUST be buffered and flushed onto socket #2!
    const chunk = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])
    await session.sendAudio?.(chunk)

    await vi.waitFor(() => {
      expect(secondSocketAudio).toContain(chunk.toString('base64'))
    }, { timeout: 2_500 })
  })
})
