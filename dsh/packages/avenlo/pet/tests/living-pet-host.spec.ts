import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { FlowBreakTracker } from '../src/flow-break.ts'
import { InnerStateNoticeScheduler, ProactiveNoticeBudget } from '../src/inner-state-notices.ts'
import { PetUiRemote } from '../src/remote.ts'
import { initialState } from '../src/state.ts'
import { extractPetChatReplyText, PetStore } from '../src/store.ts'
import { TodoStore } from '../src/todo-store.ts'
import type { PetBubbleAction, PetChatReplyView } from '../src/types.ts'

function ownerRemoteFor(ctx: Context): PetUiRemote {
  const principal: Principal = { kind: 'owner' }
  const sig = new AbortController().signal
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloPet', method: 'recordPetGesture', args: {} },
    service: 'avenloPetUi',
    peer: { id: brandString<PeerId>('living-pet-peer'), ctx, principal, interactions: 'none', signal: sig, dispose: async () => {} },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  }
  return ctx.extend({ invocation }).avenloPetUi
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
})

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-living-pet-'))
  cleanups.push(async () => {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-living-pet-')) throw new Error('unexpected dir')
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

describe('avenlo-pet living companion host features', () => {
  it('deduplicates recordPetGesture monotonically per renderer generation and forwards petting to companion', async () => {
    const dir = await createTempDir()
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    const sessionId = SessionId('gesture-root')
    await loop.create(sessionId, { provider: 'mock', model: 'mock' })

    const recordPetInteraction = vi.fn(async () => true)
    ctx.provide('avenloCompanion' as never, { recordPetInteraction } as never)

    const store = await PetStore.open(join(dir, 'pet.json'))
    cleanups.push(() => store.close())
    const lifetime = new AbortController()
    cleanups.push(async () => { lifetime.abort() })
    const todos = new TodoStore(join(dir, 'todos.json'))
    new PetUiRemote(ctx, store, lifetime.signal, todos)
    const remote = ownerRemoteFor(ctx)

    const sig = new AbortController().signal
    const manifest = JSON.stringify({ id: 'fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
    const pending = await store.importAppearance(manifest, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, sig)
    await store.confirmAppearance(pending.pendingAppearance?.requestId ?? '', true, '', sig)
    await store.configure({ enabled: true }, store.view().revision, sig)
    const generation = store.view().renderer.generation
    store.rendererReady(null, generation)

    await expect(remote.recordPetGesture('avenlo-pet', sessionId, generation, 1, 'petting', sig)).resolves.toBe(true)
    expect(recordPetInteraction).toHaveBeenCalledTimes(1)
    expect(recordPetInteraction).toHaveBeenCalledWith(sessionId, 'petting', expect.any(AbortSignal))

    // Duplicate or lower ordinal rejected without calling companion
    await expect(remote.recordPetGesture('avenlo-pet', sessionId, generation, 1, 'petting', sig)).resolves.toBe(false)
    await expect(remote.recordPetGesture('avenlo-pet', sessionId, generation, 0, 'petting', sig)).resolves.toBe(false)
    expect(recordPetInteraction).toHaveBeenCalledTimes(1)

    // Higher ordinal succeeds, including sessionless owner petting & sleep recovery (sessionId = null)
    await expect(remote.recordPetGesture('avenlo-pet', null, generation, 2, 'petting', sig)).resolves.toBe(true)
    expect(recordPetInteraction).toHaveBeenCalledTimes(2)
    expect(recordPetInteraction).toHaveBeenLastCalledWith(null, 'petting', expect.any(AbortSignal))
    await expect(remote.recordPetSleep('avenlo-pet', null, generation, 1, true, sig)).resolves.toBe(true)
    expect(recordPetInteraction).toHaveBeenLastCalledWith(null, 'sleep', expect.any(AbortSignal))
    expect(initialState().profile.frequency).toEqual({ idle: 68, turn: 5, move: 5, action: 22 })
  })

  it('extracts <spoken> or concise 1-2 plain sentences in watchChatReplies and ignores non-avenlo-pet turns', async () => {
    expect(extractPetChatReplyText('详细分析如下：\n<spoken>没问题呀，我已经帮你记下来啦！</spoken>\n```ts\nconst a = 1\n```'))
      .toBe('没问题呀，我已经帮你记下来啦！')
    expect(extractPetChatReplyText('## 结论\n- 第一句简明扼要。\n- 第二句温和补充。\n- 第三句非常长不应该放进小气泡里展示。'))
      .toBe('结论。第一句简明扼要。')
    expect(extractPetChatReplyText('[SKIP]')).toBeUndefined()

    const dir = await createTempDir()
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    const sessionId = SessionId('chat-reply-root')
    const agent = await loop.create(sessionId, { provider: 'mock', model: 'mock' })

    const store = await PetStore.open(join(dir, 'pet.json'))
    cleanups.push(() => store.close())
    const lifetime = new AbortController()
    cleanups.push(async () => { lifetime.abort() })
    new PetUiRemote(ctx, store, lifetime.signal, new TodoStore(join(dir, 'todos.json')))
    const remote = ownerRemoteFor(ctx)

    const streamAbort = new AbortController()
    cleanups.push(async () => { streamAbort.abort() })
    const received: PetChatReplyView[] = []
    const readerTask = (async () => {
      try {
        for await (const item of remote.watchChatReplies(streamAbort.signal)) {
          received.push(item)
        }
      } catch (_streamAborted) {
        // Expected when test cleanup aborts streamAbort; readerTask settles cleanly without leaking unhandled rejections.
      }
    })()

    let seq = 0
    vi.spyOn(agent.session, 'isOwnSeq').mockReturnValue(true)
    type TestSessionEventInput = SessionEvent extends infer E
      ? (E extends SessionEvent ? Omit<E, 'seq' | 'time'> : never)
      : never
    const emitEvent = (event: TestSessionEventInput): void => {
      const full: SessionEvent = { ...event, seq: SessionSeq(seq++), time: Date.now() }
      store.observeChatSessionEvent(agent.session, full)
    }

    // 1. Ordinary 'user' source turn -> strictly ignored
    emitEvent({
      type: 'user/message',
      surfaceOp: 'append',
      data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '普通消息' }] }),
    })
    emitEvent({ type: 'turn/start', data: { turn: 1 } })
    emitEvent({
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          source: { provider: 'mock', model: 'mock' },
          content: [{ type: 'text', text: '<spoken>不应回显普通消息</spoken>' }],
        }),
      },
    })
    emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await Promise.resolve()
    expect(received).toHaveLength(0)

    // 2. 'avenlo-pet' quick-chat turn (user/message -> turn/start -> assistant/message -> turn/end)
    emitEvent({
      type: 'user/message',
      surfaceOp: 'append',
      data: createUserMessage({
        source: { kind: 'avenlo-pet', sessionId, requestId: 'pet-req-1' },
        content: [{ type: 'text', text: '帮我看下天气' }],
      }),
    })
    emitEvent({ type: 'turn/start', data: { turn: 2 } })
    emitEvent({
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        turn: 2,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          source: { provider: 'mock', model: 'mock' },
          content: [{ type: 'text', text: '详细预报如下。\n<spoken>今天晴朗微风，出门很舒服哦~</spoken>' }],
        }),
      },
    })
    emitEvent({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })

    await vi.waitFor(() => {
      expect(received).toHaveLength(1)
    })
    expect(received[0]).toMatchObject({
      requestId: 'pet-req-1',
      sessionId,
      turn: 2,
      text: '今天晴朗微风，出门很舒服哦~',
    })

    // 3. Real agent-loop ordering (turn/start -> user/message -> assistant/message -> turn/end) + plain fallback
    emitEvent({ type: 'turn/start', data: { turn: 3 } })
    emitEvent({
      type: 'user/message',
      surfaceOp: 'append',
      data: createUserMessage({
        source: { kind: 'avenlo-pet', sessionId, requestId: 'pet-req-2' },
        content: [{ type: 'text', text: '一句话解释事件循环' }],
      }),
    })
    emitEvent({
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        turn: 3,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          source: { provider: 'mock', model: 'mock' },
          content: [{ type: 'text', text: '宏任务结束后会清空微任务队列。这样界面渲染就能保持流畅！\n```js\nqueueMicrotask(fn)\n```' }],
        }),
      },
    })
    emitEvent({ type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })

    await vi.waitFor(() => {
      expect(received).toHaveLength(2)
    })
    expect(received[1]).toMatchObject({
      requestId: 'pet-req-2',
      turn: 3,
      text: '宏任务结束后会清空微任务队列。这样界面渲染就能保持流畅！',
    })

    streamAbort.abort()
    await readerTask
  })

  it('shares global 20m / 4-per-day budget across FlowBreakTracker and InnerStateNoticeScheduler and clears on panic-silent', () => {
    vi.useFakeTimers()
    let clock = new Date('2026-11-24T10:00:00+08:00').getTime()
    const budget = new ProactiveNoticeBudget({ now: () => clock, minGapMs: 20 * 60_000, maxDailyNotices: 4 })

    let silent = false
    const proactivity = 65
    const activeCall = false
    let rootsIdle = true
    let vitals = { hunger: 0.75, thirst: 0.2, sleepiness: 0.3 }
    const resting: 'awake' | 'nap' | 'sleep' = 'awake'

    const notices: { text: string; actions?: readonly PetBubbleAction[] }[] = []
    let clearedCount = 0

    const flowTracker = new FlowBreakTracker({
      now: () => clock,
      budget,
      allRootsIdle: () => rootsIdle,
      isSilent: () => silent,
      hasActiveCall: () => activeCall,
      proactivity: () => proactivity,
      minBuckets: 1,
      minCompletedTurns: 1,
      idleDelayMs: 100,
      cooldownMs: 1_000,
      maxDailyNotices: 4,
      pushNotice: (_sid, text) => {
        notices.push({ text })
        return true
      },
    })
    cleanups.push(async () => { flowTracker.dispose() })

    const innerScheduler = new InnerStateNoticeScheduler({
      now: () => clock,
      budget,
      pollIntervalMs: 0,
      kindCooldownMs: 30 * 60_000,
      allRootsIdle: () => rootsIdle,
      isSilent: () => silent,
      proactivity: () => proactivity,
      hasActiveCall: () => activeCall,
      readCompanionState: () => ({
        sessionId: SessionId('living-s1'),
        vitals,
        resting,
      }),
      pushNotice: (_sid, text, _ttl, options) => {
        notices.push({ text, ...(options?.actions ? { actions: options.actions } : {}) })
        return true
      },
      clearNotices: () => { clearedCount++ },
    })
    cleanups.push(async () => { innerScheduler.dispose() })

    // 1. Hunger >= 0.62 surfaces interactive feed/snooze notice (#1 of 4 today)
    vitals = { hunger: 0.64, thirst: 0.2, sleepiness: 0.3 }
    expect(innerScheduler.evaluateNow()).toBe(true)
    expect(notices).toHaveLength(1)
    expect(notices[0]?.actions).toEqual([
      { id: 'feed', label: '喂一口', primary: true },
      { id: 'snooze', label: '晚点' },
    ])

    // 2. FlowBreakTracker respects shared 20m global gap AND default 30m gapResetMs!
    clock += 10 * 60_000
    flowTracker.observe(SessionId('living-s1'), { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    vi.advanceTimersByTime(100)
    expect(notices).toHaveLength(1)

    // After 25m gap (<= 30m default gapResetMs), FlowBreakTracker emits (#2 of 4 today)
    clock += 25 * 60_000
    flowTracker.observe(SessionId('living-s1'), { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    vi.advanceTimersByTime(100)
    expect(notices).toHaveLength(2)

    // 3. Sleepiness >= 0.72 surfaces gentle simulated sleep/dismiss notice after 20m (#3 of 4 today)
    clock += 21 * 60_000
    vitals = { hunger: 0.3, thirst: 0.2, sleepiness: 0.74 }
    expect(innerScheduler.evaluateNow()).toBe(true)
    expect(notices).toHaveLength(3)
    expect(notices[2]?.actions).toEqual([
      { id: 'sleep', label: '去睡觉', primary: true },
      { id: 'dismiss', label: '再陪会儿' },
    ])

    // 4. Diary share queued while roots busy, surfaces once roots settle after 20m (#4 of 4 today)
    clock += 21 * 60_000
    rootsIdle = false
    expect(innerScheduler.onLifeGenerated({ sessionId: 'living-s1', kind: 'diary' })).toBe(false)
    expect(notices).toHaveLength(3)
    rootsIdle = true
    innerScheduler.onRootTurnSettled()
    vi.advanceTimersByTime(1_600)
    expect(notices).toHaveLength(4)
    expect(notices[3]?.actions).toEqual([
      { id: 'open-session', label: '去看看', primary: true, sessionId: 'living-s1' },
      { id: 'dismiss', label: '晚点看' },
    ])

    // 5. Daily cap of 4/day blocks any 5th notice on the same day even after 1h!
    clock += 60 * 60_000
    vitals = { hunger: 0.9, thirst: 0.5, sleepiness: 0.9 }
    expect(innerScheduler.evaluateNow()).toBe(false)
    expect(notices).toHaveLength(4)

    // 6. Panic-silent and silent-changed immediately clear active bubbles and block queued diary shares
    innerScheduler.onPanicSilent(true)
    expect(clearedCount).toBe(1)
    innerScheduler.onSilentChanged(false)
    silent = true
    innerScheduler.onSilentChanged(true)
    expect(clearedCount).toBe(2)
  })

  it('delegates InnerStateNoticeScheduler ambient checks and recording to host attentionGate when available', () => {
    const clock = Date.UTC(2026, 3, 10, 11, 0, 0)
    const checked: string[] = []
    const recorded: string[] = []
    let allow = false

    const scheduler = new InnerStateNoticeScheduler({
      now: () => clock,
      pollIntervalMs: 0,
      attentionGate: () => ({
        canEmitAmbient: (category) => {
          checked.push(category)
          return allow
        },
        recordAmbientEmitted: (category) => {
          recorded.push(category)
        },
      }),
      allRootsIdle: () => true,
      isSilent: () => false,
      proactivity: () => 80,
      readCompanionState: () => ({
        sessionId: SessionId('living-s2'),
        vitals: { hunger: 0.7, thirst: 0.1, sleepiness: 0.1 },
        resting: 'awake',
      }),
      pushNotice: () => true,
      clearNotices: () => {},
    })
    cleanups.push(async () => { scheduler.dispose() })

    expect(scheduler.evaluateNow()).toBe(false)
    expect(checked).toEqual(['hunger'])
    expect(recorded).toEqual([])

    allow = true
    expect(scheduler.evaluateNow()).toBe(true)
    expect(checked).toEqual(['hunger', 'hunger'])
    expect(recorded).toEqual(['hunger'])
  })
})
