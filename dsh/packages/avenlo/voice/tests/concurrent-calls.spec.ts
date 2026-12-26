import { beforeEach, describe, expect, it, vi } from 'vitest'
import { LiveCallRegistry } from '../src/controller.ts'
import type { VoiceProvider, VoiceProviderSession } from '../src/provider/types.ts'
import { createTestAgent } from './test-doubles.ts'

const wire = vi.hoisted(() => ({ start: vi.fn(), close: vi.fn() }))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

async function settle() { for (let i = 0; i < 30; i++) await Promise.resolve() }

function fakeProvider(): VoiceProvider {
  return {
    kind: 'aliyun',
    status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
    start: async (): Promise<VoiceProviderSession> => {
      const started = await wire.start() as { callId: string }
      return {
        kind: 'aliyun',
        callId: started.callId,
        transport: 'aliyun-websocket',
        connect: async () => {},
        send: async () => {},
        sendAudio: async () => {},
        cancelSpeech: async () => {},
        close: async () => { await wire.close() },
      }
    },
  }
}

const startedSession = { callId: 'fixture-call' }
const request = { sessionId: 'fixture-session' }

function registry() {
  const { agent } = createTestAgent()
  return new LiveCallRegistry(() => agent, { aliyun: fakeProvider() })
}

beforeEach(() => {
  vi.resetAllMocks()
  wire.start.mockResolvedValue(startedSession)
  wire.close.mockResolvedValue(undefined)
})

describe('one registry has one call even across concurrent browser requests', () => {
  it('voice-confirm keeps the same close operation addressable until the provider settles', async () => {
    const pending = deferred<undefined>()
    wire.close.mockReturnValueOnce(pending.promise)
    const calls = registry(), first = await calls.start(request)
    let second: Promise<void> | undefined
    try {
      const closing = first.close()
      await settle()
      const stillClosing = calls.get(first.callToken)
      expect(stillClosing).toBeDefined()
      let secondSettled = false
      second = stillClosing!.close().finally(() => { secondSettled = true })
      await settle()
      expect(secondSettled).toBe(false)
      expect(wire.close).toHaveBeenCalledTimes(1)
      pending.resolve(undefined)
      await Promise.all([closing, second])
      expect(calls.get(first.callToken)).toBeUndefined()
    } finally { pending.resolve(undefined); await second; await calls.closeAll() }
  })

  it('voice-confirm blocks a new provider start after a failed close until a retry succeeds', async () => {
    const calls = registry(), first = await calls.start(request)
    try {
      wire.close.mockRejectedValue(new Error('synthetic close failure'))
      await expect(first.close()).rejects.toThrow('synthetic close failure')
      expect(calls.get(first.callToken)).toBeDefined()
      const result = await calls.start(request).then(() => 'started', () => 'blocked')
      expect(result).toBe('blocked')
      expect(wire.start).toHaveBeenCalledTimes(1)
      wire.close.mockResolvedValue(undefined)
      await first.close()
      const next = await calls.start(request)
      expect(calls.get(next.callToken)).toBeDefined()
    } finally { wire.close.mockResolvedValue(undefined); await calls.closeAll() }
  })

  it('serializes two overlapping starts and leaves only the later call', async () => {
    const firstSignal = deferred<typeof startedSession>()
    wire.start.mockReturnValueOnce(firstSignal.promise)
    const calls = registry()
    const first = calls.start(request)
    await settle()
    const second = calls.start(request)
    await settle()
    const concurrentSignals = wire.start.mock.calls.length
    firstSignal.resolve(startedSession)
    const [a, b] = await Promise.all([first, second])
    try {
      expect(concurrentSignals).toBe(1)
      expect(calls.get(a.callToken)).toBeUndefined()
      expect(calls.get(b.callToken)).toBeDefined()
      expect(wire.close).toHaveBeenCalledOnce()
    } finally { await calls.closeAll() }
  })

  it('a failed start does not poison the next queued dial', async () => {
    const firstSignal = deferred<typeof startedSession>()
    wire.start.mockReturnValueOnce(firstSignal.promise)
    const calls = registry()
    const first = calls.start(request).catch((error: unknown) => error)
    await settle()
    const second = calls.start(request)
    firstSignal.reject(new Error('fixture start failed'))
    const [failure, next] = await Promise.all([first, second])
    try {
      expect(failure).toBeInstanceOf(Error)
      expect(calls.get(next.callToken)).toBeDefined()
    } finally { await calls.closeAll() }
  })

  it('closeAll is a barrier for starts already in flight or queued', async () => {
    const firstSignal = deferred<typeof startedSession>()
    wire.start.mockReturnValueOnce(firstSignal.promise)
    const calls = registry()
    const first = calls.start(request)
    await settle()
    const second = calls.start(request)
    const closed = calls.closeAll()
    firstSignal.resolve(startedSession)
    const [a, b] = await Promise.all([first, second])
    await closed
    const survivors = [a, b].filter(call => calls.get(call.callToken) !== undefined)
    await calls.closeAll()
    expect(survivors).toHaveLength(0)
    expect(wire.close).toHaveBeenCalledTimes(2)
  })
})
