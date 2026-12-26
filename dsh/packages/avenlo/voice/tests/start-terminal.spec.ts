import { describe, expect, it } from 'vitest'
import { LiveCallRegistry } from '../src/controller.ts'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.ts'
import { createTestAgent } from './test-doubles.ts'

describe('provider termination during call startup', () => {
  it.each(['close', 'error'] as const)(
    'rejects the dial when the provider reports %s before returning its session',
    async (terminal) => {
      let closed = false
      const provider: VoiceProvider = {
        kind: 'aliyun',
        status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
        start: async (_input, events: VoiceProviderEvents) => {
          if (terminal === 'close') events.onClose('fixture provider closed')
          else events.onEvent({ type: 'error', message: 'fixture provider error' })
          return {
            kind: 'aliyun', callId: 'fixture', transport: 'aliyun-websocket',
            connect: async () => {}, send: async () => {}, sendAudio: async () => {},
            cancelSpeech: async () => {}, close: async () => { closed = true },
          }
        },
      }
      const { agent } = createTestAgent()
      const registry = new LiveCallRegistry(() => agent, { aliyun: provider })
      try {
        await expect(registry.start({ sessionId: 'fixture' })).rejects.toThrow()
        expect(closed).toBe(true)
      } finally {
        await registry.closeAll()
      }
    },
  )

  it.each(['close', 'error'] as const)(
    'waits for provider cleanup when %s arrives during connect',
    async (terminal) => {
      let releaseClose!: () => void
      const closing = new Promise<void>((resolve) => { releaseClose = resolve })
      let closeCount = 0
      let closeStarted!: () => void
      const started = new Promise<void>((resolve) => { closeStarted = resolve })
      const provider: VoiceProvider = {
        kind: 'aliyun',
        status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
        start: async (_input, events) => ({
          kind: 'aliyun', callId: 'fixture', transport: 'aliyun-websocket',
          connect: async () => {
            if (terminal === 'close') events.onClose('fixture provider closed')
            else events.onEvent({ type: 'error', message: 'fixture provider error' })
          },
          send: async () => {}, sendAudio: async () => {}, cancelSpeech: async () => {},
          close: async () => { closeCount++; closeStarted(); await closing },
        }),
      }
      const { agent } = createTestAgent()
      const registry = new LiveCallRegistry(() => agent, { aliyun: provider })
      const outcome = registry.start({ sessionId: 'fixture' })
        .then(() => 'started', () => 'failed')
      try {
        await started
        let settled = false
        void outcome.then(() => { settled = true })
        await Promise.resolve()
        expect(settled).toBe(false)
        expect(closeCount).toBe(1)
        releaseClose()
        expect(await outcome).toBe('failed')
        expect(closeCount).toBe(1)
      } finally {
        releaseClose()
        await outcome
        await registry.closeAll()
      }
    },
  )

  it('retains a failed startup cleanup for retry before another dial', async () => {
    let starts = 0
    let closes = 0
    let allowClose = false
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, events) => {
        starts++
        if (starts === 1) events.onClose('fixture provider closed')
        return {
          kind: 'aliyun', callId: 'fixture', transport: 'aliyun-websocket',
          connect: async () => {}, send: async () => {}, sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: async () => { closes++; if (!allowClose) throw new Error('fixture cleanup failed') },
        }
      },
    }
    const { agent } = createTestAgent()
    const registry = new LiveCallRegistry(() => agent, { aliyun: provider })
    try {
      await expect(registry.start({ sessionId: 'fixture' })).rejects.toThrow('setup and cleanup failed')
      expect(closes).toBe(1)
      await expect(registry.start({ sessionId: 'fixture' })).rejects.toThrow('fixture cleanup failed')
      expect(starts).toBe(1)
      allowClose = true
      const next = await registry.start({ sessionId: 'fixture' })
      expect(registry.get(next.callToken)).toBeDefined()
    } finally {
      allowClose = true
      await registry.closeAll()
    }
  })
})
