import { afterEach, describe, expect, it, vi } from 'vitest'
import { LiveCallRegistry, type LiveUiEvent } from '../src/controller.ts'
import { createFakeAliyunProvider, createTestAgent } from './test-doubles.ts'

describe('LiveCallSession teardown and cross-agent inbox isolation', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('schedules no delayed verifyTimer after turn.done and keeps zero timers on close', async () => {
    vi.useFakeTimers()
    const target = createTestAgent('session-verify')
    const { provider, getEvents } = createFakeAliyunProvider()
    const registry = new LiveCallRegistry(() => target.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'session-verify' })
    const events = getEvents()
    expect(events).toBeDefined()

    events!.onEvent({ type: 'input_transcript.added', item: { text: '帮我查一下文件里的报错' } })
    events!.onEvent({ type: 'turn.done', turn: { role: 'user', transcript: '帮我查一下文件里的报错' } })
    events!.onEvent({ type: 'output_transcript.added', item: { text: '大概是网络波动。' } })
    events!.onEvent({ type: 'turn.done', turn: { role: 'assistant', transcript: '大概是网络波动。' } })

    expect(vi.getTimerCount()).toBe(0)
    await call.close()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ignores inbox claimed and discarded events from unrelated agents on non-sessionOwned calls', async () => {
    const owned = createTestAgent('session-owned-false')
    const foreign = createTestAgent('session-foreign')
    const { provider, getEvents } = createFakeAliyunProvider()
    const registry = new LiveCallRegistry(() => owned.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'session-owned-false' })
    const ui: LiveUiEvent[] = []
    call.subscribe(event => ui.push(event))
    try {
      getEvents()!.onEvent({
        type: 'delegation.created',
        item: {
          type: 'delegation',
          target: 'client',
          id: 'del-iso',
          content: [{ type: 'input_text', text: 'check isolation' }],
        },
      })
      const sent = owned.followup.mock.calls[0]?.[0]
      if (!sent) throw new Error('expected delegation followup')

      owned.ctx.emit('agent/inbox/claimed', { agent: foreign.agent, message: sent, turn: 42 })
      owned.ctx.emit('agent/inbox/discarded', { agent: foreign.agent, message: sent })

      const receipts = ui
        .filter((event): event is Extract<LiveUiEvent, { type: 'task-receipt' }> => event.type === 'task-receipt')
        .map(event => event.receipt.status)
      expect(receipts).toEqual(['queued'])
    } finally {
      await call.close()
    }
  })
})
