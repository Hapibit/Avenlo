// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createControlChannel, createSkydiveSessionActions, resolveMainSessionId } from '../src/client/skydive-session.ts'
import { createSkydiveVoicePreviewSource, watchSkydivePreview } from '../src/client/skydive-preview.ts'

function events() {
  const listeners = new Set<() => void>()
  return {
    listeners,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    notify() {
      for (const listener of listeners) listener()
    },
  }
}

function chat(id: string) {
  const live = events()
  let change: unknown
  let entries: Array<{ event: unknown }> = []
  const changes = events()
  const snapshot = { running: false, removed: false, promptError: undefined as { op: string } | undefined }
  const cancel = vi.fn(async () => ({ ok: true }))
  const binding = {
    sessionId: id,
    eventSource: { ...live, getSnapshot: () => ({ change, entries }) },
    session: {
      getSnapshot: () => snapshot,
      subscribe: changes.subscribe,
      cancel,
    },
  }
  return {
    binding, changes, snapshot, cancel,
    append: (event: unknown) => { change = { kind: 'append', entries: [{ event }] }; live.notify() },
    replace: (...events: unknown[]) => {
      entries = events.map(event => ({ event }))
      change = { kind: 'replace', entries }
      live.notify()
    },
  }
}

it('streams only the marked turn, ignoring reasoning, tool arguments, stale attempts, and other sessions', () => {
  const { ctx, a, b } = fixture()
  const preview = vi.fn()
  const stop = watchSkydivePreview(ctx, 'a', preview, () => () => {}, { viewing: 'Viewing', controlling: 'Controlling' })
  const delta = (text: string, type = 'text-delta') => ({
    type: 'assistant/live-chunk', data: { attemptId: 'a1', chunk: { type, text } },
  })
  a.append(delta('ordinary chat'))
  a.append({ type: 'user/message', data: { source: { kind: 'avenlo-voice', skydive: true } } })
  b.append(delta('other session'))
  a.append(delta('hidden', 'reasoning-delta'))
  a.append(delta('arguments', 'tool-call-delta'))
  a.append(delta('<spo'))
  expect(preview).not.toHaveBeenCalled()
  a.append(delta('ken>正在'))
  expect(preview).toHaveBeenCalledExactlyOnceWith('正在')
  a.append(delta('检查</spoken>'))
  a.append({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '<spoken>正在检查</spoken>' }] } } })
  expect(preview).toHaveBeenLastCalledWith('正在检查')
  a.append({ type: 'tool/call', seq: 1, data: { name: 'avenlo_observe_screen', callId: 'x', arguments: { hidden: true } } })
  expect(preview).toHaveBeenLastCalledWith('Viewing')
  a.append({ type: 'tool/result', seq: 2, sourceEventSeqs: [1], data: { message: { toolCallId: 'x', source: { callId: 'x' } } } })
  expect(preview).toHaveBeenLastCalledWith('')
  a.append({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  a.append(delta('not in control'))
  expect(preview).toHaveBeenCalledTimes(4)
  stop()
  expect(a.binding.eventSource.listeners.size).toBe(0)
})

it('restores only an open control attempt on subscription or reconnect and continues its text', () => {
  const { ctx, a } = fixture()
  const preview = vi.fn()
  const start = { type: 'turn/start', data: { turn: 3 } }
  const control = { type: 'user/message', data: { source: { kind: 'user', skydive: true } } }
  const delta = (text: string) => ({
    type: 'assistant/live-chunk', data: { attemptId: 'a', turn: 3, chunk: { type: 'text-delta', text } },
  })
  a.snapshot.running = true
  a.replace(start, control, delta('正在'))
  const stop = watchSkydivePreview(ctx, 'a', preview, () => () => {}, { viewing: 'Viewing', controlling: 'Controlling' })
  expect(preview).toHaveBeenCalledExactlyOnceWith('正在')
  a.replace(start, control, delta('正在检查'))
  expect(preview).toHaveBeenLastCalledWith('正在检查')
  a.append(delta('窗口'))
  a.append({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '正在检查窗口' }] } } })
  expect(preview).toHaveBeenLastCalledWith('正在检查窗口')
  a.replace(start, control, delta('已结束'), { type: 'turn/end' })
  expect(preview).toHaveBeenLastCalledWith('')
  preview.mockClear()
  a.replace(start, control, delta('旧任务'), { type: 'turn/end' }, start, delta('普通会话'))
  a.replace(start, control, ...Array.from({ length: 520 }, () => delta('过长')))
  expect(preview).not.toHaveBeenCalled()
  // P2: restore() also restores active tool/call caption, clears on matching tool/result, and ignores cross-turn tools.
  const toolCall = { type: 'tool/call', seq: 11, data: { name: 'avenlo_observe_act', callId: 'c11', turn: 3 } }
  const toolResult = { type: 'tool/result', seq: 12, sourceEventSeqs: [11], data: { turn: 3, message: { toolCallId: 'c11', source: { callId: 'c11' } } } }
  const otherTurnTool = { type: 'tool/call', seq: 13, data: { name: 'avenlo_observe_screen', callId: 'c13', turn: 2 } }
  a.replace(start, control, toolCall)
  expect(preview).toHaveBeenLastCalledWith('Controlling')
  a.replace(start, control, toolCall, otherTurnTool)
  expect(preview).toHaveBeenLastCalledWith('Controlling')
  a.replace(start, control, toolCall, toolResult)
  expect(preview).toHaveBeenLastCalledWith('')
  stop()
})

it('P1-5: createSkydiveVoicePreviewSource preserves tool caption on passive clear and cancels on working->muted transition even when transcript was already undefined or still populated', () => {
  vi.useFakeTimers()
  try {
    const { ctx, a } = fixture()
    const preview = vi.fn()
    let emitPhase!: (phase: string) => void
    let sessionView: { skydiveActive?: boolean; snapshot?: unknown } = { skydiveActive: true, snapshot: {} }
    const source = createSkydiveVoicePreviewSource(
      (listener) => { emitPhase = listener; return () => {} },
      () => sessionView,
    )
    const stop = watchSkydivePreview(ctx, 'a', preview, source, { viewing: 'Viewing', controlling: 'Controlling' })

    // 1. working with transcript -> passive clear (transcript=undefined, phase=working) keeps tool caption -> muted cancels!
    a.append({ type: 'turn/start', data: { turn: 1 } })
    a.append({ type: 'user/message', data: { source: { kind: 'avenlo-voice', skydive: true } } })
    sessionView = { skydiveActive: true, snapshot: { transcript: { text: '打开设置', role: 'user', final: true } } }
    emitPhase('working')
    a.append({ type: 'tool/call', seq: 1, data: { name: 'avenlo_observe_act', callId: 'c1', turn: 1 } })
    vi.advanceTimersByTime(50)
    expect(preview).toHaveBeenLastCalledWith('Controlling')

    sessionView = { skydiveActive: true, snapshot: {} }
    emitPhase('working')
    vi.advanceTimersByTime(50)
    a.append({ type: 'tool/call', seq: 2, data: { name: 'avenlo_observe_screen', callId: 'c2', turn: 1 } })
    vi.advanceTimersByTime(50)
    expect(preview).toHaveBeenLastCalledWith('Viewing')

    // Transition working -> muted while transcript is STILL undefined must emit cancelled=true!
    emitPhase('muted')
    preview.mockClear()
    a.append({ type: 'tool/call', seq: 3, data: { name: 'avenlo_observe_act', callId: 'c3', turn: 1 } })
    vi.advanceTimersByTime(50)
    expect(preview).not.toHaveBeenCalled()

    // 2. New turn where snapshot.transcript is STILL populated when phase transitions directly to muted -> must cancel!
    emitPhase('listening')
    a.append({ type: 'turn/start', data: { turn: 2 } })
    a.append({ type: 'user/message', data: { source: { kind: 'avenlo-voice', skydive: true } } })
    sessionView = { skydiveActive: true, snapshot: { transcript: { text: '关闭窗口', role: 'user', final: true } } }
    emitPhase('working')
    a.append({ type: 'tool/call', seq: 4, data: { name: 'avenlo_observe_act', callId: 'c4', turn: 2 } })
    vi.advanceTimersByTime(50)
    expect(preview).toHaveBeenLastCalledWith('Controlling')

    emitPhase('muted')
    preview.mockClear()
    a.append({ type: 'tool/call', seq: 5, data: { name: 'avenlo_observe_screen', callId: 'c5', turn: 2 } })
    vi.advanceTimersByTime(50)
    expect(preview).not.toHaveBeenCalled()
    stop()
  } finally {
    vi.useRealTimers()
  }
})

it('P1-5: passive empty voice transcript clear does not falsely cancel active tool captions, while explicit cancelled=true does', () => {
  vi.useFakeTimers()
  try {
    const { ctx, a } = fixture()
    const preview = vi.fn()
    let notifyVoice!: (text: string, role: 'assistant' | 'user', final: boolean, cancelled?: boolean) => void
    const stop = watchSkydivePreview(ctx, 'a', preview, (cb) => { notifyVoice = cb; return () => {} }, { viewing: 'Viewing', controlling: 'Controlling' })
    a.append({ type: 'turn/start', data: { turn: 1 } })
    a.append({ type: 'user/message', data: { source: { kind: 'avenlo-voice', skydive: true } } })
    a.append({ type: 'tool/call', seq: 1, data: { name: 'avenlo_observe_screen', callId: 'c1' } })
    expect(preview).toHaveBeenLastCalledWith('Viewing')

    // Passive clear (transcript === undefined during active call, cancelled = false) MUST NOT cancel command caption stream.
    notifyVoice('', 'user', true, false)
    vi.advanceTimersByTime(50)
    a.append({ type: 'tool/call', seq: 2, data: { name: 'avenlo_observe_act', callId: 'c2' } })
    vi.advanceTimersByTime(50)
    expect(preview).toHaveBeenLastCalledWith('Controlling')

    // Explicit cancellation (muted/error/idle, cancelled = true) MUST cancel command caption stream cleanly.
    notifyVoice('', 'user', true, true)
    preview.mockClear()
    a.append({ type: 'tool/call', seq: 3, data: { name: 'avenlo_observe_screen', callId: 'c3' } })
    vi.advanceTimersByTime(50)
    expect(preview).not.toHaveBeenCalled()
    stop()
  } finally {
    vi.useRealTimers()
  }
})

function fixture() {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  const a = chat('a')
  const b = chat('b')
  const list = events()
  const revoke = vi.fn(async () => ({ ok: true, value: { active: false } }))
  const byId = {
    a: { id: 'a', title: 'Chat A', retainedBy: { mainView: 1 } },
    b: { id: 'b', title: 'Chat B', retainedBy: { mainView: 0 } },
  }
  const sessionsStub: unknown = {
    list: { getSnapshot: () => ({ byId }), subscribe: list.subscribe },
    binding: (id: string) => id === 'a' ? a.binding : id === 'b' ? b.binding : undefined,
  }
  const remoteStub: unknown = { avenloObservation: { revoke } }
  ctx.provide('sessions', sessionsStub as Context['sessions'])
  ctx.provide('remote', remoteStub as Context['remote'])
  const owner = { id: 'a' as SessionId | undefined }
  const changed = events()
  const channel = {
    currentId: () => resolveMainSessionId(ctx) ?? '' as SessionId,
    activeId: () => owner.id,
    subscribe: changed.subscribe,
  }
  return {
    ctx, a, b, byId, list, revoke, owner, changed, actions: createSkydiveSessionActions(ctx, channel),
    select: (...ids: string[]) => {
      for (const row of Object.values(byId)) row.retainedBy.mainView = Number(ids.includes(row.id))
      list.notify()
    },
  }
}

it('reserves a distinct voice-only root, inherits the selected model and releases it exactly once', async () => {
  const { ctx } = fixture()
  const create = vi.fn(async (request: { sessionId: string }) => request.sessionId)
  const release = vi.fn()
  const retain = vi.fn((sessionId: string) => ({ sessionId, release, ready: Promise.resolve(chat(sessionId).binding) }))
  Object.assign(ctx.sessions, { create, retain })
  const channel = createControlChannel(ctx)
  const id = channel.currentId()
  expect(id).toMatch(/^avenlo-skydive-/u)
  expect(channel.activeId()).toBeUndefined()
  expect(create).not.toHaveBeenCalled()
  const { signal } = new AbortController()
  await channel.prepare(id, signal)
  expect(create).toHaveBeenCalledExactlyOnceWith({ sessionId: id, inheritModelFrom: 'a' })
  expect(retain).toHaveBeenCalledExactlyOnceWith(id, { source: 'controllerOperation', signal })
  expect(channel.activeId()).toBe(id)
  expect(Object.keys(createSkydiveSessionActions(ctx, channel)).sort()).toEqual(['stopTask', 'watchTarget'])
  channel.release(id)
  expect(channel.activeId()).toBeUndefined()
  expect(channel.currentId()).not.toBe(id)
  channel.dispose()
  expect(release).toHaveBeenCalledOnce()
})

it('releases a late controller binding when the model source changes during startup', async () => {
  const { ctx, select } = fixture()
  const channel = createControlChannel(ctx)
  const id = channel.currentId()
  const release = vi.fn()
  Object.assign(ctx.sessions, {
    create: async () => id,
    retain: () => {
      select('b')
      return { sessionId: id, release, ready: Promise.resolve(chat(id).binding) }
    },
  })
  await expect(channel.prepare(id, new AbortController().signal)).rejects.toThrow('Control session changed')
  expect(channel.activeId()).toBeUndefined()
  expect(release).toHaveBeenCalledOnce()
  channel.dispose()
})

it('revokes before cancelling even when a voice task has not yet appeared as running', async () => {
  const { actions, select, a, b, revoke } = fixture()
  const { signal } = new AbortController()
  select('b')
  await actions.stopTask('a', signal)
  expect(revoke).toHaveBeenCalledExactlyOnceWith('a', signal)
  expect(revoke).toHaveBeenCalledBefore(a.cancel)
  expect(a.cancel).toHaveBeenCalledOnce()
  expect(b.cancel).not.toHaveBeenCalled()
  await expect(actions.stopTask('b')).rejects.toThrow('Control session changed')
  expect(revoke).toHaveBeenCalledOnce()
})

it('propagates cancellation and stop-confirmation failures without skipping revocation', async () => {
  const { a, actions, revoke } = fixture()
  a.snapshot.running = true
  a.cancel.mockRejectedValueOnce(new Error('cancel unavailable'))
  await expect(actions.stopTask('a')).rejects.toThrow('cancel unavailable')
  a.snapshot.promptError = { op: 'stop' }
  await expect(actions.stopTask('a')).rejects.toThrow('Skydive stop not confirmed')
  expect(revoke).toHaveBeenCalledTimes(2)
  expect(revoke).toHaveBeenCalledBefore(a.cancel)
})

it('cancels on revocation failure and keeps requiring confirmed revocation when the binding is gone', async () => {
  const { a, actions, revoke, owner } = fixture()
  revoke.mockRejectedValueOnce(new Error('offline'))
  await expect(actions.stopTask('a')).rejects.toThrow('offline')
  expect(a.cancel).toHaveBeenCalledOnce()
  owner.id = 'gone' as SessionId
  revoke.mockResolvedValueOnce({ ok: true, value: { active: true } })
  await expect(actions.stopTask('gone')).rejects.toThrow('access still active')
  expect(revoke).toHaveBeenLastCalledWith('gone', undefined)
})

it('only publishes the retained task state and tears down listeners on handoff and disposal', () => {
  const { actions, a, b, list, byId, select, owner, changed } = fixture()
  const listener = vi.fn()
  const off = actions.watchTarget(listener)
  expect(listener).toHaveBeenCalledExactlyOnceWith({ id: 'a', running: false })
  byId.a.title = 'Renamed A'
  list.notify()
  expect(listener).toHaveBeenCalledOnce()
  a.snapshot.running = true
  a.changes.notify()
  expect(listener).toHaveBeenLastCalledWith({ id: 'a', running: true })
  select('a', 'b')
  expect(listener).toHaveBeenLastCalledWith({ id: '', running: false })
  expect(a.changes.listeners.size).toBe(0)
  select('b')
  expect(listener).toHaveBeenLastCalledWith({ id: 'b', running: false })
  expect(b.changes.listeners.size).toBe(0)
  owner.id = 'b' as SessionId
  changed.notify()
  expect(b.changes.listeners.size).toBe(1)
  off()
  expect(list.listeners.size + b.changes.listeners.size + changed.listeners.size).toBe(0)
  listener.mockClear()
  select('a')
  b.changes.notify()
  expect(listener).not.toHaveBeenCalled()
})
