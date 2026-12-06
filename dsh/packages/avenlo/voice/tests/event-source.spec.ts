import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { subscribeLiveEvents } from '../src/client/api.ts'

class FixtureEventSource extends EventTarget {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 2
  static latest: FixtureEventSource
  readyState = FixtureEventSource.CONNECTING
  close = vi.fn(() => { this.readyState = FixtureEventSource.CLOSED })
  constructor(readonly url: string) { super(); FixtureEventSource.latest = this }
}
beforeEach(() => vi.stubGlobal('EventSource', FixtureEventSource))
afterEach(() => vi.unstubAllGlobals())

describe('call event subscription termination', () => {
  it('keeps the event stream beneath the Web mount and encodes its call identity', () => {
    const unsubscribe = subscribeLiveEvents('call + token', vi.fn())
    const resolved = new URL(FixtureEventSource.latest.url, 'https://app.example/shell/dsh/')
    expect(resolved.pathname).toBe('/shell/dsh/plugins/avenlo-voice/events')
    expect(resolved.searchParams.get('call')).toBe('call + token')
    unsubscribe()
  })

  it('reports a permanently closed HTTP subscription so stale calls tear down', () => {
    const event = vi.fn()
    const unsubscribe = subscribeLiveEvents('removed-token', event)
    const source = FixtureEventSource.latest
    source.readyState = FixtureEventSource.CLOSED
    source.dispatchEvent(new Event('error'))
    const message: unknown = expect.any(String)
    expect(event).toHaveBeenCalledWith({
      type: 'error',
      message,
      kind: 'network',
    })
    expect(source.close).toHaveBeenCalledOnce()
    unsubscribe()
  })

  it('does not turn a retryable connection interruption into a terminal call error', () => {
    const event = vi.fn()
    const unsubscribe = subscribeLiveEvents('active-token', event)
    FixtureEventSource.latest.dispatchEvent(new Event('error'))
    expect(event).not.toHaveBeenCalled()
    expect(FixtureEventSource.latest.close).not.toHaveBeenCalled()
    unsubscribe()
  })

  it('still delivers provider error messages carried in SSE frames', () => {
    const event = vi.fn()
    const unsubscribe = subscribeLiveEvents('active-token', event)
    FixtureEventSource.latest.dispatchEvent(new MessageEvent('error', { data: JSON.stringify({ type: 'error', message: 'fixture provider failed' }) }))
    expect(event).toHaveBeenCalledWith({ type: 'error', message: 'fixture provider failed' })
    unsubscribe()
  })

  it('delivers usage frames without turning them into remaining minutes', () => {
    const event = vi.fn()
    const unsubscribe = subscribeLiveEvents('active-token', event)
    const usage = {
      type: 'usage',
      source: 'session.usage.updated',
      metrics: [{ name: 'input_tokens', value: 12 }],
    }
    FixtureEventSource.latest.dispatchEvent(new MessageEvent('usage', {
      data: JSON.stringify(usage),
    }))
    expect(event).toHaveBeenCalledWith(usage)
    unsubscribe()
  })

  it('delivers task receipt frames without rewriting their handoff text', () => {
    const event = vi.fn()
    const unsubscribe = subscribeLiveEvents('active-token', event)
    const receipt = {
      id: 'delegation-1',
      input: '现在优化',
      handoff: '<realtime_delegation>\n现在优化\n</realtime_delegation>',
      context: [],
      requestKind: 'new',
      route: 'followup',
      status: 'queued',
      createdAt: 1,
      updatedAt: 1,
    }
    FixtureEventSource.latest.dispatchEvent(new MessageEvent('task-receipt', {
      data: JSON.stringify({ type: 'task-receipt', receipt }),
    }))
    expect(event).toHaveBeenCalledWith({ type: 'task-receipt', receipt })
    unsubscribe()
  })
})
