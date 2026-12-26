import { beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeSocket {
  readyState: number
  closeError?: Error
  emit(event: string, ...args: unknown[]): boolean
  finishOpen(): void
  finishClose(): void
}

const wire = vi.hoisted(() => ({ sockets: [] as FakeSocket[] }))

vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events')
  class Socket extends EventEmitter {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSING = 2
    static readonly CLOSED = 3
    readyState = Socket.CONNECTING
    closeError?: Error
    constructor() { super(); wire.sockets.push(this) }
    send(): void {}
    close(): void {
      if (this.closeError !== undefined) throw this.closeError
      this.readyState = Socket.CLOSING
    }
    terminate(): void { this.readyState = Socket.CLOSING }
    finishOpen(): void { this.readyState = Socket.OPEN; this.emit('open') }
    finishClose(): void { this.readyState = Socket.CLOSED; this.emit('close', 1000, Buffer.alloc(0)) }
  }
  return { default: Socket }
})

import { AliyunVoiceProvider } from '../src/aliyun/client.ts'

beforeEach(() => { wire.sockets.length = 0 })

describe('voice-confirm waits for the actual provider transport close', () => {
  it('keeps Aliyun stop pending through the closing handshake and retryable after a close error', async () => {
    const provider = new AliyunVoiceProvider({ DASHSCOPE_API_KEY: 'fixture' })
    const session = await provider.start({
      sessionId: 'session', realtimeSessionId: 'realtime', voice: 'Cherry', instructions: 'fixture',
      signal: new AbortController().signal,
    }, { onEvent: () => {}, onClose: () => {}, onAudio: () => {} })
    const connected = session.connect()
    const socket = wire.sockets[0]!
    socket.finishOpen()
    socket.emit('message', JSON.stringify({ type: 'session.created' }))
    socket.emit('message', JSON.stringify({ type: 'session.updated' }))
    await connected
    socket.closeError = new Error('close failed')
    await expect(session.close()).rejects.toThrow('close failed')
    delete socket.closeError
    let finished = false
    const closing = session.close().then(() => { finished = true })
    await Promise.resolve()
    expect(finished).toBe(false)
    socket.finishClose()
    await closing
    expect(finished).toBe(true)
  })
})
