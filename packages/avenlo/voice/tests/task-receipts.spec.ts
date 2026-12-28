import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent, type UserMessage } from '@deepseek-ai/dsh-session'
import type { LiveClientMessage, LiveServerEvent } from '../src/protocol.ts'
import type { VoiceProviderEvents } from '../src/provider/types.ts'
import {
  mergeLiveTaskReceipt,
  stopTrackingLiveTaskReceipts,
  type LiveTaskReceipt,
} from '../src/receipts.ts'

import { LiveCallRegistry, type LiveUiEvent } from '../src/controller.ts'
import { LIVE_HEAR_COMMAND } from '../src/ids.ts'
import { createDetachedTestSession, createFakeAliyunProvider, createTestAgent } from './test-doubles.ts'

function receiptMatching(fields: Partial<LiveTaskReceipt>): unknown {
  return expect.objectContaining(fields)
}

const wire = {
  liveEvent: undefined as undefined | ((event: LiveServerEvent) => void),
}

function createReceiptRegistry(agent: ReturnType<typeof createTestAgent>['agent']) {
  const { provider } = createFakeAliyunProvider({
    onConnect: (events) => { wire.liveEvent = (event) => { events.onEvent(event) } },
  })
  return new LiveCallRegistry(() => agent, { aliyun: provider })
}

function fixtureAgent() {
  const built = createTestAgent('fixture-session')
  return {
    agent: built.agent,
    session: built.session,
    events: built.events,
    followup: built.followup,
    emit(
      name: 'agent/inbox/claimed' | 'agent/inbox/discarded' | 'session/event',
      ...args: unknown[]
    ) {
      if (name === 'agent/inbox/claimed') {
        const payload = args[0] as { message: UserMessage; turn: number }
        built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: payload.message, turn: payload.turn })
        return
      }
      if (name === 'agent/inbox/discarded') {
        const payload = args[0] as { message: UserMessage }
        built.ctx.emit('agent/inbox/discarded', { agent: built.agent, message: payload.message })
        return
      }
      built.ctx.emit('session/event', built.session, args[1] as SessionEvent)
    },
  }
}

function delegation(id: string, text: string): LiveServerEvent {
  return {
    type: 'delegation.created',
    item: {
      type: 'delegation',
      target: 'client',
      id,
      content: [{ type: 'input_text', text }],
    },
  }
}

beforeEach(() => { wire.liveEvent = undefined })

describe('delegation task receipt walking skeleton', () => {
  it('keeps completed Omni utterances in the original Session even after the call ends', async () => {
    const { agent, followup } = createTestAgent()
    const session = createDetachedTestSession(agent.id)
    const { provider, getEvents } = createFakeAliyunProvider()
    const registry = new LiveCallRegistry(() => ({ ...agent, session }), { aliyun: provider })
    const call = await registry.start({ sessionId: agent.id })
    try {
      const events = getEvents()
      if (!events?.onFinalTranscript) throw new Error('expected final transcription callback')
      events.onEvent({ type: 'input_transcript.added', item: { text: '你' } })
      expect(session.snapshotEvents()).toEqual([])

      events.onEvent({ type: 'input_transcript.added', item: { text: '你好' } })
      events.onFinalTranscript('greeting-1', '你好')
      events.onEvent({ type: 'user.speech.started' })
      events.onEvent({ type: 'input_transcript.added', item: { text: '你好' } })
      events.onFinalTranscript('greeting-2', '你好')
      events.onFinalTranscript('greeting-1', '你好')
      expect(followup).not.toHaveBeenCalled()

      events.onEvent({ type: 'user.speech.started' })
      events.onEvent({ type: 'input_transcript.added', item: { text: '帮我查一下文件里的报错' } })
      events.onFinalTranscript('task-1', '帮我查一下文件里的报错')
      events.onEvent(delegation('tool-1', '请检查报错'))
      expect(followup).toHaveBeenCalledOnce()
    } finally {
      await call.close()
    }

    const log = session.snapshotEvents()
    const commands = log.filter(event => event.type === 'command/run').filter(event => event.data.name === LIVE_HEAR_COMMAND)
    expect(commands.map(event => event.data.args)).toEqual(['你好', '你好', '帮我查一下文件里的报错'])
    expect(new Set(commands.map(event => event.data.commandId)).size).toBe(3)
    expect(log.flatMap(event => event.type === 'command/done' ? [event.data.commandId] : []))
      .toEqual(commands.map(event => event.data.commandId))
    expect(log.some(event => event.type === 'user/message')).toBe(false)
    expect(createDetachedTestSession(session.id, log).deriveMessages()).toEqual([])
  })

  it('flows controller dispatch through replayable SSE events into client receipt state', async () => {
    const fixture = fixtureAgent()
    const registry = createReceiptRegistry(fixture.agent)
    const call = await registry.start({ sessionId: 'fixture-session' })
    const events: LiveUiEvent[] = []
    call.subscribe(event => events.push(event))
    try {
      wire.liveEvent?.(delegation('delegation-1', 'How would you optimize this without changing it?'))

      expect(fixture.followup).toHaveBeenCalledOnce()
      const sent = fixture.followup.mock.calls[0]?.[0]
      if (!sent) throw new Error('expected followup message')
      const firstBlock = sent.content[0]
      const firstText = firstBlock?.type === 'text' ? firstBlock.text : ''
      expect(firstText).toContain('<input>How would you optimize this without changing it?</input>')

      const queued = events.find((event): event is Extract<LiveUiEvent, { type: 'task-receipt' }> =>
        event.type === 'task-receipt' && event.receipt.status === 'queued')
      expect(queued?.receipt).toMatchObject({
        id: 'delegation-1',
        input: 'How would you optimize this without changing it?',
        requestKind: 'new',
        route: 'followup',
        status: 'queued',
      })

      const replay: LiveUiEvent[] = []
      call.subscribe(event => replay.push(event))()
      const replayed = replay.find((event): event is Extract<LiveUiEvent, { type: 'task-receipt' }> =>
        event.type === 'task-receipt')
      if (!replayed) throw new Error('expected replayed task receipt')
      const sseFrame = JSON.parse(JSON.stringify(replayed)) as typeof replayed
      let clientReceipts: readonly LiveTaskReceipt[] = []
      clientReceipts = mergeLiveTaskReceipt(clientReceipts, sseFrame.receipt)
      expect(clientReceipts).toEqual([queued?.receipt])

      fixture.emit('agent/inbox/claimed', { message: sent, turn: 7 })
      expect(events).toContainEqual({
        type: 'task-receipt',
        receipt: receiptMatching({ id: 'delegation-1', status: 'running', claimedTurn: 7 }),
      })

      fixture.emit('session/event', fixture.session, {
        type: 'assistant/message',
        seq: 1,
        time: 1,
        data: {
          turn: 7,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: 'text', text: 'Here is the analysis; no files changed.' }],
            source: { provider: 'mock', model: 'mock' },
          }),
        },
      })
      fixture.emit('session/event', fixture.session, {
        type: 'turn/end',
        seq: SessionSeq(2),
        time: 2,
        data: { turn: 7, reason: { kind: 'completed' } },
      } satisfies SessionEvent)
      expect(events).toContainEqual({
        type: 'task-receipt',
        receipt: receiptMatching({ id: 'delegation-1', status: 'replied' }),
      })
    } finally {
      await call.close()
    }
  })

  it('dispatches one message per item id while allowing repeated text under a new id', async () => {
    const fixture = fixtureAgent()
    const registry = createReceiptRegistry(fixture.agent)
    const call = await registry.start({ sessionId: 'fixture-session' })
    try {
      const first = delegation('same-id', 'Run tests')
      wire.liveEvent?.(first)
      wire.liveEvent?.(first)
      wire.liveEvent?.(delegation('new-id', 'Run tests'))
      expect(fixture.followup).toHaveBeenCalledTimes(2)
    } finally {
      await call.close()
    }
  })

  it('includes the current unpresented user transcript when a fragment delegates before turn.done', async () => {
    const fixture = fixtureAgent()
    const registry = createReceiptRegistry(fixture.agent)
    const call = await registry.start({ sessionId: 'fixture-session' })
    const events: LiveUiEvent[] = []
    call.subscribe(event => events.push(event))
    try {
      wire.liveEvent?.({
        type: 'input_transcript.added',
        item: { text: '假如让你优化插件，你会怎么做' },
      })
      wire.liveEvent?.({
        type: 'turn.created',
        turn: { role: 'user', transcript: '假如让你优化插件，你会怎么做' },
      })
      // Assistant output auto-closes the current user bucket without presenting
      // it into `spoken`; the handoff must still retain that user context.
      wire.liveEvent?.({
        type: 'output_transcript.added',
        item: { text: '我先说思路。' },
      })
      wire.liveEvent?.(delegation('fragment', '就这个'))

      const sent = fixture.followup.mock.calls[0]?.[0]
      if (!sent) throw new Error('expected followup message')
      const sentText = sent.content[0]?.type === 'text' ? sent.content[0].text : ''
      expect(sentText).toContain('<input>就这个</input>')
      expect(sentText).toContain('user: 假如让你优化插件，你会怎么做')
      expect(events).toContainEqual({
        type: 'task-receipt',
        receipt: receiptMatching({
          id: 'fragment',
          input: '就这个',
          context: [{ role: 'user', text: '假如让你优化插件，你会怎么做' }],
        }),
      })
    } finally {
      await call.close()
    }
  })

  it('keeps an 11,999-character current user context intact without exceeding the 12,000-character cap', async () => {
    const fixture = fixtureAgent()
    const registry = createReceiptRegistry(fixture.agent)
    const call = await registry.start({ sessionId: 'fixture-session' })
    const events: LiveUiEvent[] = []
    call.subscribe(event => events.push(event))
    try {
      wire.liveEvent?.({
        type: 'turn.done',
        turn: { role: 'user', transcript: 'p'.repeat(200) },
      })
      const current = 'c'.repeat(11_999)
      wire.liveEvent?.({ type: 'input_transcript.added', item: { text: current } })
      wire.liveEvent?.(delegation('context-cap', '现在优化'))

      const receiptEvent = events.find((event): event is Extract<LiveUiEvent, { type: 'task-receipt' }> =>
        event.type === 'task-receipt' && event.receipt.id === 'context-cap')
      if (!receiptEvent) throw new Error('expected capped context receipt')
      expect(receiptEvent.receipt.input).toBe('现在优化')
      expect(receiptEvent.receipt.context.at(-1)?.text).toBe(current)
      expect(receiptEvent.receipt.context.map(line => line.text.length).reduce((sum, length) => sum + length, 0))
        .toBeLessThanOrEqual(12_000)
      expect(receiptEvent.receipt.context[0]?.text).toBe('…')
    } finally {
      await call.close()
    }
  })

  it('marks a claimed turn with no assistant text as no-reply', async () => {
    const fixture = fixtureAgent()
    const registry = createReceiptRegistry(fixture.agent)
    const call = await registry.start({ sessionId: 'fixture-session' })
    const events: LiveUiEvent[] = []
    call.subscribe(event => events.push(event))
    try {
      wire.liveEvent?.(delegation('no-reply', 'Check status'))
      const sent = fixture.followup.mock.calls[0]?.[0]
      fixture.emit('agent/inbox/claimed', { message: sent, turn: 8 })
      fixture.emit('session/event', fixture.session, {
        type: 'turn/end',
        seq: SessionSeq(1),
        time: 1,
        data: { turn: 8, reason: { kind: 'completed' } },
      } satisfies SessionEvent)
      expect(events).toContainEqual({
        type: 'task-receipt',
        receipt: receiptMatching({ id: 'no-reply', status: 'no-reply' }),
      })
    } finally {
      await call.close()
    }
  })

  it('does not regress a synchronously claimed or discarded receipt back to queued', async () => {
    const fixture = fixtureAgent()
    const registry = createReceiptRegistry(fixture.agent)
    const call = await registry.start({ sessionId: 'fixture-session' })
    const events: LiveUiEvent[] = []
    call.subscribe(event => events.push(event))
    try {
      fixture.followup.mockImplementationOnce((message) => {
        fixture.emit('agent/inbox/claimed', { message, turn: 9 })
      })
      wire.liveEvent?.(delegation('sync-claimed', 'Inspect the state'))
      const claimedStatuses = events
        .filter((event): event is Extract<LiveUiEvent, { type: 'task-receipt' }> =>
          event.type === 'task-receipt' && event.receipt.id === 'sync-claimed')
        .map(event => event.receipt.status)
      expect(claimedStatuses).toEqual(['queued', 'running'])

      fixture.followup.mockImplementationOnce((message) => {
        fixture.emit('agent/inbox/discarded', { message })
      })
      wire.liveEvent?.(delegation('sync-discarded', 'Inspect the state again'))
      const discardedStatuses = events
        .filter((event): event is Extract<LiveUiEvent, { type: 'task-receipt' }> =>
          event.type === 'task-receipt' && event.receipt.id === 'sync-discarded')
        .map(event => event.receipt.status)
      expect(discardedStatuses).toEqual(['queued', 'discarded'])
      expect(events.slice(events.findIndex(event => event.type === 'task-receipt'
        && event.receipt.id === 'sync-discarded')).filter(event => event.type === 'phase'))
        .not.toContainEqual({ type: 'phase', phase: 'working' })
    } finally {
      await call.close()
    }
  })

  it('uses the real turn-end reason and never promotes a failed turn with text to replied', async () => {
    const fixture = fixtureAgent()
    const registry = createReceiptRegistry(fixture.agent)
    const call = await registry.start({ sessionId: 'fixture-session' })
    const events: LiveUiEvent[] = []
    call.subscribe(event => events.push(event))
    try {
      wire.liveEvent?.(delegation('failed-turn', 'Inspect the failure'))
      const sent = fixture.followup.mock.calls[0]?.[0]
      fixture.emit('agent/inbox/claimed', { message: sent, turn: 10 })
      fixture.events.push({
        type: 'assistant/message',
        seq: SessionSeq(1),
        time: 1,
        data: {
          turn: 10,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: 'text', text: 'Partial text before failure.' }],
            source: { provider: 'mock', model: 'mock' },
          }),
          stream: [],
        },
        surfaceOp: 'append',
      })
      fixture.emit('session/event', fixture.session, {
        type: 'turn/end',
        seq: SessionSeq(2),
        time: 2,
        data: { turn: 10, reason: { kind: 'error', error: { message: 'fixture failed', code: 'FIXTURE' } } },
      } satisfies SessionEvent)
      expect(events).toContainEqual({
        type: 'task-receipt',
        receipt: receiptMatching({ id: 'failed-turn', status: 'failed', error: 'fixture failed' }),
      })
      expect(events).not.toContainEqual({
        type: 'task-receipt',
        receipt: receiptMatching({ id: 'failed-turn', status: 'replied' }),
      })
    } finally {
      await call.close()
    }
  })

  it('keeps every active client receipt and only the 24 most recent settled receipts', () => {
    let receipts: readonly LiveTaskReceipt[] = []
    for (let index = 0; index < 30; index += 1) {
      receipts = mergeLiveTaskReceipt(receipts, receipt(`settled-${index}`, 'replied', index))
    }
    receipts = mergeLiveTaskReceipt(receipts, receipt('queued', 'queued', 31))
    receipts = mergeLiveTaskReceipt(receipts, receipt('running', 'running', 32))
    expect(receipts.filter(item => item.status === 'replied')).toHaveLength(24)
    expect(receipts.map(item => item.id)).toContain('queued')
    expect(receipts.map(item => item.id)).toContain('running')
  })

  it('freezes active page-local receipts when the call stops', () => {
    const receipts = [
      receipt('queued', 'queued', 1),
      receipt('running', 'running', 2),
      receipt('replied', 'replied', 3),
    ]
    expect(stopTrackingLiveTaskReceipts(receipts, 10).map(item => [item.id, item.status])).toEqual([
      ['queued', 'tracking-stopped'],
      ['running', 'tracking-stopped'],
      ['replied', 'replied'],
    ])
  })

  it('never schedules delayed 2.5s host-verify on turn.done and dispatches immediately on final ASR', async () => {
    vi.useFakeTimers()
    const fixture = fixtureAgent()
    const sentMessages: LiveClientMessage[] = []
    let providerEvents: VoiceProviderEvents | undefined
    const { provider } = createFakeAliyunProvider({
      onConnect: (events) => {
        providerEvents = events
        wire.liveEvent = (event) => { events.onEvent(event) }
      },
      onSend: (message) => { sentMessages.push(message as LiveClientMessage) },
    })
    const registry = new LiveCallRegistry(() => fixture.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'fixture-session' })
    const events: LiveUiEvent[] = []
    call.subscribe(event => events.push(event))
    try {
      wire.liveEvent?.({ type: 'input_transcript.added', item: { text: '为什么一直重复的？' } })
      wire.liveEvent?.({ type: 'output_transcript.added', item: { text: '抱歉，刚才没控制好节奏。' } })
      wire.liveEvent?.({ type: 'turn.done', turn: { role: 'assistant', transcript: '抱歉，刚才没控制好节奏。' } })
      await vi.advanceTimersByTimeAsync(3_000)
      expect(fixture.followup).not.toHaveBeenCalled()

      wire.liveEvent?.({ type: 'input_transcript.added', item: { text: '帮我查一下文件里的报错' } })
      wire.liveEvent?.({ type: 'output_transcript.added', item: { text: '好的，我猜可能是超时。' } })
      wire.liveEvent?.({ type: 'turn.done', turn: { role: 'assistant', transcript: '好的，我猜可能是超时。' } })
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(fixture.followup).not.toHaveBeenCalled()
      expect(sentMessages).toEqual([])

      providerEvents?.onFinalTranscript?.('asr-1', '帮我查一下文件里的报错')
      expect(fixture.followup).toHaveBeenCalledOnce()
      expect(events).toContainEqual({
        type: 'task-receipt',
        receipt: receiptMatching({ id: 'asr:asr-1', input: '帮我查一下文件里的报错', status: 'queued' }),
      })
    } finally {
      await call.close()
      vi.useRealTimers()
    }
  })
})

function receipt(id: string, status: LiveTaskReceipt['status'], timestamp: number): LiveTaskReceipt {
  return {
    id,
    input: id,
    handoff: id,
    context: [],
    requestKind: 'new',
    route: 'followup',
    status,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
}
