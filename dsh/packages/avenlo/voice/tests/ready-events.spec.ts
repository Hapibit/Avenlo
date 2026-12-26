import { describe, expect, it } from 'vitest'
import { LiveCallRegistry } from '../src/controller.ts'
import { createFakeAliyunProvider, createTestAgent } from './test-doubles.ts'

async function call(proofOnConnect = false) {
  const { agent } = createTestAgent()
  const { provider, getEvents } = createFakeAliyunProvider({
    onConnect: (events) => {
      if (proofOnConnect) events.onEvent({ type: 'session.updated', session: { id: 'fixture-service' } })
    },
  })
  const registry = new LiveCallRegistry(() => agent, { aliyun: provider })
  const handle = await registry.start({ sessionId: 'fixture-session' })
  return { handle, getEvents }
}

describe('backend readiness is a distinct replayable proof', () => {
  it('does not announce listening when only the provider transport opens', async () => {
    const { handle, getEvents } = await call()
    try {
      const events: unknown[] = []
      handle.subscribe(event => events.push(event))
      expect(events).toContainEqual({ type: 'phase', phase: 'connecting' })
      getEvents()?.onEvent({ type: 'session.started', session: { id: 'fixture-service' } })
      expect(events).toContainEqual({ type: 'ready' })
      expect(events).toContainEqual({ type: 'phase', phase: 'listening' })
      const replay: unknown[] = []
      handle.subscribe(event => replay.push(event))
      expect(replay).toContainEqual({ type: 'ready' })
    } finally { await handle.close() }
  })

  it('replays proof received before the browser has subscribed', async () => {
    const { handle } = await call(true)
    try {
      const events: unknown[] = []
      handle.subscribe(event => events.push(event))
      expect(events).toContainEqual({ type: 'ready' })
      expect(events).toContainEqual({ type: 'phase', phase: 'listening' })
    } finally { await handle.close() }
  })
})
