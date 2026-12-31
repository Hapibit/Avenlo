import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { MemoryId } from '@deepseek-ai/dsh-avenlo-memory/types'
import { AVENLO_EXPLAIN_REACTION_EVENT } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { RemoteError, type TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { expect, it, vi } from 'vitest'
import { inject, mountMemoryUi } from '../src/client/mount.ts'
import { MemoryEntry } from '../src/client/MemoryEntry.tsx'
import { createQqRemoteBridge } from '../src/client/qq/qq-remote-bridge.ts'
import { QqCompanionPane } from '../src/client/qq/QqCompanionPane.tsx'
import type { MemoryEntryInjected, MemoryOwnerInjected, PersonalTodoActions } from '../src/client/types.ts'

const contributions: TypertRemoteContribution[] = [
  { package: '@deepseek-ai/dsh-avenlo-memory', descriptors: [] },
  { package: '@deepseek-ai/dsh-avenlo-companion', descriptors: [] },
]
function assertActions(value: unknown): asserts value is MemoryEntryInjected {
  assert(typeof value === 'object' && value !== null)
  assert('sessionId' in value && typeof value.sessionId === 'string')
  assert('review' in value && typeof value.review === 'function')
}

function assertReview(value: unknown): asserts value is Required<Pick<MemoryOwnerInjected, 'requestReview'>> {
  assert(typeof value === 'object' && value !== null)
  assert('requestReview' in value && typeof value.requestReview === 'function')
}

function assertTodoActions(value: unknown): asserts value is { todoActions: Pick<PersonalTodoActions, 'available' | 'list' | 'add'> } {
  assert(typeof value === 'object' && value !== null && 'todoActions' in value)
  const { todoActions } = value
  assert(typeof todoActions === 'object' && todoActions !== null)
  assert('available' in todoActions && typeof todoActions.available === 'function')
  assert('list' in todoActions && typeof todoActions.list === 'function')
  assert('add' in todoActions && typeof todoActions.add === 'function')
}
async function fixture(failSecond = false) {
  const ctx = new Context()
  const withdrawn: string[] = []
  const review = vi.fn(async () => ({ ok: true as const, value: { approve: [], reject: [] } }))
  const sessionPrompt = vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } }))
  ctx.provide('sessions', { binding: vi.fn(() => ({ session: { prompt: sessionPrompt, getSnapshot: () => ({ subagent: null }) } })), subagentAddress: vi.fn() } as never)
  const ownerPrepare = vi.fn(async (command: object) => ({ ok: true as const, value: { id: 'owner-plan', requiresConfirmation: false, summary: 'cautious', before: [], after: [], command } }))
  let failGeneration = false, failTrial = false, failGrowth = false, failReview = false
  const enqueueGeneration = vi.fn(async (_sessionId: SessionId, _kind: string, _date: string, _signal: AbortSignal) => failGeneration
    ? { ok: false as const, error: new RemoteError('avenlo-companion/read-failed', 'synthetic rejection', {}) }
    : { ok: true as const, value: { queued: true as const, requestId: 'request-id' } })
  const enqueueStyleTrial = vi.fn(async (_sessionId: SessionId, _signal: AbortSignal) => failTrial
    ? { ok: false as const, error: new RemoteError('avenlo-companion/read-failed', 'trial rejected', {}) }
    : { ok: true as const, value: { text: 'captured trial' } })
  const requestGrowthEvolution = vi.fn(async (_sessionId: SessionId, _signal: AbortSignal) => failGrowth
    ? { ok: false as const, error: new RemoteError('avenlo-companion/read-failed', 'growth rejected', {}) }
    : { ok: true as const, value: { queued: true as const, requestId: 'growth-id' } })
  const requestReview = vi.fn(async (_sessionId: SessionId, _signal: AbortSignal) => failReview
    ? { ok: false as const, error: new RemoteError('avenlo-companion/read-failed', 'review rejected', {}) }
    : { ok: true as const, value: { queued: true as const, requestId: 'review-id' } })
  const recordLearningSignal = vi.fn(async () => ({ ok: true as const, value: { recorded: true } }))
  class Remote extends Service {
    constructor() { super(ctx, 'remote') }
    async $mount(contribution: TypertRemoteContribution) {
      if (failSecond && contribution === contributions[1]) throw new Error('second mount failed')
      return async () => { withdrawn.push(contribution.package) }
    }
  }
  new Remote()
  ctx.provide('remote:avenloMemory', { review, overview: vi.fn(), ownerOverview: vi.fn(), prepareOwner: ownerPrepare, commitOwner: vi.fn(), cancelOwner: vi.fn(), requestReview })
  if (!failSecond) ctx.provide('remote:avenloCompanion', { persona: vi.fn(), enqueueGeneration, enqueueStyleTrial, requestGrowthEvolution, recordLearningSignal })
  ctx.provide('locale', new LocaleRuntime(ctx))
  const unregisterResource = vi.fn()
  class Resources extends Service {
    constructor() { super(ctx, 'resources') }
    register = vi.fn(() => unregisterResource)
  }
  const resources = new Resources()
  await ctx.plugin(SlotRegistry)
  ctx.slots.register({ name: 'root', children: {
    'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
    main: { kind: 'keyed', scope: 'root' }, 'sidebar.panellist': { kind: 'list', scope: 'root' },
    'tool.call.toolview': { kind: 'keyed', scope: 'session' },
  } } as never, () => null)
  return {
    ctx, review, sessionPrompt, ownerPrepare, enqueueGeneration, enqueueStyleTrial,
    requestGrowthEvolution, requestReview, recordLearningSignal,
    rejectGeneration: () => { failGeneration = true }, rejectTrial: () => { failTrial = true },
    rejectGrowth: () => { failGrowth = true }, rejectReview: () => { failReview = true }, withdrawn, resources, unregisterResource }
}

it('routes generation to the selected Session Remote and propagates rejection without prompting', async () => {
  const f = await fixture()
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber
    const page = f.ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')!
    const injected = Reflect.apply(page.inject!, undefined, []) as { companionActions: NonNullable<MemoryEntryInjected['companionActions']> }
    const sessionId = 'selected-root' as SessionId, signal = new AbortController().signal
    await injected.companionActions.generate!(sessionId, 'diary', '2026-11-13', signal)
    expect(f.enqueueGeneration).toHaveBeenCalledWith(sessionId, 'diary', '2026-11-13', signal)
    expect(f.sessionPrompt).not.toHaveBeenCalled()
    f.rejectGeneration()
    await expect(injected.companionActions.generate!(sessionId, 'diary', '2026-11-13', signal)).rejects.toThrow('synthetic rejection')
  } finally { await f.ctx.fiber.dispose() }
})

it('mounts the human header entry and routes its action to the current Session without a prompt', async () => {
  const f = await fixture()
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber
    const entry = f.ctx.slots.entries('conversation.session.header.utilities').find(entry => entry.component === MemoryEntry)
    expect(entry).toBeDefined()
    const sessionId = 'selected-session' as SessionId
    const injected: unknown = Reflect.apply(entry!.inject!, undefined, [sessionId])
    assertActions(injected)
    const actions = injected
    expect(actions.sessionId).toBe(sessionId)
    const signal = new AbortController().signal
    await actions.review(['draft-one' as MemoryId], signal)
    expect(f.review).toHaveBeenCalledWith(sessionId, ['draft-one'], signal)
    expect(f.sessionPrompt).not.toHaveBeenCalled()
    expect(f.resources.register).toHaveBeenCalledTimes(3)
    expect(f.ctx.slots.entries('conversation.input.left')).toEqual([])
    expect(f.ctx.slots.entries('conversation.input.right')).toEqual([])
    expect(f.ctx.slots.entries('conversation.composer.dock')).toEqual([])
    await fiber.dispose()
    expect(f.ctx.slots.entries('conversation.session.header.utilities').some(entry => entry.component === MemoryEntry)).toBe(false)
    expect(f.unregisterResource).toHaveBeenCalledTimes(3)
    expect(f.withdrawn).toEqual([...contributions].reverse().map(contribution => contribution.package))
  } finally { await f.ctx.fiber.dispose() }
})

it('wires the captured Session to the owner style-trial Remote and propagates rejection', async () => {
  const f = await fixture()
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber
    const entry = f.ctx.slots.entries('conversation.session.header.utilities').find(entry => entry.component === MemoryEntry)!
    const sessionId = 'selected-root' as SessionId, signal = new AbortController().signal
    const actions = Reflect.apply(entry.inject!, undefined, [sessionId]) as MemoryEntryInjected
    await expect(actions.companionActions!.tryStyle!(sessionId, signal)).resolves.toBe('captured trial')
    expect(f.enqueueStyleTrial).toHaveBeenCalledWith(sessionId, signal)
    expect(f.sessionPrompt).not.toHaveBeenCalled()
    expect(f.review).not.toHaveBeenCalled()
    f.rejectTrial()
    await expect(actions.companionActions!.tryStyle!(sessionId, signal)).rejects.toThrow('trial rejected')
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('wires growth evolution to the companion Remote and memory review to the owner Session Remote', async () => {
  const f = await fixture()
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber
    const entry = f.ctx.slots.entries('conversation.session.header.utilities').find(entry => entry.component === MemoryEntry)!
    const sessionId = 'selected-root' as SessionId, signal = new AbortController().signal
    const actions = Reflect.apply(entry.inject!, undefined, [sessionId]) as MemoryEntryInjected
    await actions.companionActions!.evolveGrowth!(sessionId, signal)
    expect(f.requestGrowthEvolution).toHaveBeenCalledWith(sessionId, 'current', signal)
    f.rejectGrowth()
    await expect(actions.companionActions!.evolveGrowth!(sessionId, signal)).rejects.toThrow('growth rejected')
    const page = f.ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')!
    const owner: unknown = Reflect.apply(page.inject!, undefined, [])
    assertReview(owner)
    await owner.requestReview(sessionId, signal)
    expect(f.requestReview).toHaveBeenCalledWith(sessionId, signal)
    f.rejectReview()
    await expect(owner.requestReview(sessionId, signal)).rejects.toThrow('review rejected')
    expect(f.sessionPrompt).not.toHaveBeenCalled()
    expect(f.review).not.toHaveBeenCalled()
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('keeps the memory page and session tools mounted without the companion namespace', async () => {
  const f = await fixture(true)
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber
    expect(f.ctx.slots.entries('conversation.session.header.utilities').some(entry => entry.component === MemoryEntry)).toBe(true)
    expect(f.ctx.slots.entriesOfSlot('main').some(entry => entry.options.key === 'avenlo-companion')).toBe(true)
    expect(f.resources.register).toHaveBeenCalledTimes(2)
    expect(f.withdrawn).toEqual([])
    await fiber.dispose()
    expect(f.withdrawn).toEqual([contributions[0]!.package])
  } finally { await f.ctx.fiber.dispose() }
})

it('pairs an official global sidebar entry with a main panel and releases both on unload', async () => {
  const f = await fixture()
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber
    const navigation = f.ctx.slots.entriesOfSlot('sidebar.panellist').find(entry => entry.options.id === 'avenlo-companion')
    const page = f.ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')
    expect(navigation).toBeDefined()
    expect(page).toBeDefined()
    const label = navigation!.options.label
    assert(typeof label === 'function')
    const companionLabel = label()
    expect(companionLabel).toBeTruthy()
    await fiber.dispose()
    expect(() => label()).not.toThrow()
    expect(f.ctx.slots.entriesOfSlot('sidebar.panellist').some(entry => entry.options.id === 'avenlo-companion')).toBe(false)
    expect(f.ctx.slots.entriesOfSlot('main').some(entry => entry.options.key === 'avenlo-companion')).toBe(false)
  } finally { await f.ctx.fiber.dispose() }
})

it('opens global memory management without injecting or inventing a Session', async () => {
  const f = await fixture()
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber
    const page = f.ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')!
    const injected = Reflect.apply(page.inject!, undefined, []) as Pick<MemoryOwnerInjected, 'prepareMemory'> & { hooks?: { locale?: unknown } }
    expect(typeof injected.prepareMemory).toBe('function')
    expect(injected.hooks?.locale).toBe(f.ctx.locale)
    const command = { kind: 'cautious', enabled: false } as const
    const signal = new AbortController().signal
    await injected.prepareMemory(command, signal)
    expect(f.ownerPrepare).toHaveBeenCalledWith(command, signal)
    expect(injected).not.toHaveProperty('sessionId')
  } finally { await f.ctx.fiber.dispose() }
})

it('makes the existing optional pet owner available to the companion page without mounting it', async () => {
  const f = await fixture()
  try {
    const calls = {
      listTodos: vi.fn(async () => ({ ok: true as const, value: [{ id: '1', text: '共享待办', done: false, dueAt: null, updatedAt: 1 }] })),
      addTodo: vi.fn(async () => ({ ok: true as const, value: {} })),
      updateTodo: vi.fn(async () => ({ ok: true as const, value: {} })),
      removeTodo: vi.fn(async () => ({ ok: true as const, value: 1 })),
    }
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber
    const page = f.ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')!
    const injected: unknown = Reflect.apply(page.inject!, undefined, [])
    assertTodoActions(injected)
    expect(injected.todoActions.available()).toBe(false)
    f.ctx.provide('remote:avenloPet' as never, calls as never)
    expect(injected.todoActions.available()).toBe(true)
    const signal = new AbortController().signal
    expect(await injected.todoActions.list(signal)).toEqual([{ id: '1', text: '共享待办', done: false, dueAt: null, updatedAt: 1 }])
    await injected.todoActions.add({ text: '新事项', dueAt: null }, signal)
    expect(calls.addTodo).toHaveBeenCalledWith({ text: '新事项', dueAt: null }, signal)
    expect(f.withdrawn).toEqual([])
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('forwards avenlo/explain-reaction events to remote.avenloCompanion.recordLearningSignal with dedup and cleans up on dispose', async () => {
  const f = await fixture()
  try {
    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber

    const payload = {
      sessionId: 'learn-session-1',
      callId: 'call-1',
      title: '二分查找实验台',
      kind: 'confused',
      topic: '循环退出条件',
      detail: 'left=2, right=2',
      timestamp: Date.now(),
    }
    ;(f.ctx.emit as (name: string, detail: unknown) => void)('avenlo/explain-reaction', payload)
    // Immediate duplicate with identical payload is deduplicated
    ;(f.ctx.emit as (name: string, detail: unknown) => void)('avenlo/explain-reaction', payload)
    expect(f.recordLearningSignal).toHaveBeenCalledTimes(1)
    expect(f.recordLearningSignal).toHaveBeenCalledWith(
      'learn-session-1',
      'confused',
      '循环退出条件',
      '二分查找实验台',
      'left=2, right=2',
      expect.any(AbortSignal),
    )

    await fiber.dispose()
    ;(f.ctx.emit as (name: string, detail: unknown) => void)('avenlo/explain-reaction', {
      ...payload,
      callId: 'call-2',
      kind: 'aha',
    })
    expect(f.recordLearningSignal).toHaveBeenCalledTimes(1)
  } finally { await f.ctx.fiber.dispose() }
})

it('routes getPetDigest through remote.avenloMemory.getPetDigest preserving id, summary, and updatedAt', async () => {
  const f = await fixture()
  try {
    const digestPayload = [
      {
        id: 'mem-digest-1',
        kind: 'habit' as const,
        category: 'user_fact' as const,
        text: '喜欢喝冰美式',
        summary: '早起习惯喝冰美式',
        updatedAt: '2026-11-27T08:30:00.000Z',
      },
      {
        id: 'cue:c-2',
        kind: 'promise' as const,
        category: 'cue' as const,
        text: '周末一起整理代码',
        summary: '周末一起整理代码',
        updatedAt: '2026-11-27T12:00:00.000Z',
      },
    ]
    const getPetDigest = vi.fn(async () => ({ ok: true as const, value: digestPayload }))
    const fallbackDigest = vi.fn(() => [])
    const memoryRemote = (f.ctx.get as (name: string) => Record<string, unknown>)('remote:avenloMemory')
    memoryRemote.getPetDigest = getPetDigest
    ;(f.ctx.provide as (name: string, value: unknown) => void)('avenloMemoryDigest', { getPetDigest: fallbackDigest })

    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber

    const page = f.ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')!
    const injected = Reflect.apply(page.inject!, undefined, []) as Pick<MemoryOwnerInjected, 'getPetDigest' | 'companionActions'>
    const signal = new AbortController().signal
    const sessionId = 'root-digest-1'

    const directItems = await injected.getPetDigest!(signal, sessionId)
    expect(getPetDigest).toHaveBeenCalledWith(sessionId, signal)
    expect(fallbackDigest).not.toHaveBeenCalled()
    expect(directItems).toEqual(digestPayload)

    const companionItems = await injected.companionActions!.getPetDigest!(signal, sessionId)
    expect(getPetDigest).toHaveBeenCalledTimes(2)
    expect(getPetDigest).toHaveBeenNthCalledWith(2, sessionId, signal)
    expect(fallbackDigest).not.toHaveBeenCalled()
    expect(companionItems).toEqual(digestPayload)

    getPetDigest.mockResolvedValueOnce({
      ok: false as const,
      error: new RemoteError('avenlo-memory/read-failed', 'digest rpc failed', {}),
    } as never)
    await expect(injected.getPetDigest!(signal, sessionId)).rejects.toThrow('digest rpc failed')

    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('commits capsule approveDraft/rejectDraft owner plans even with requiresConfirmation and cleans up on error', async () => {
  const f = await fixture()
  try {
    interface MockMemoryRemote {
      prepareOwner?: ReturnType<typeof vi.fn>
      commitOwner?: ReturnType<typeof vi.fn>
      cancelOwner?: ReturnType<typeof vi.fn>
    }
    const memoryRemote = Object(f.ctx.remote.avenloMemory) as MockMemoryRemote
    assert(memoryRemote.prepareOwner !== undefined && memoryRemote.commitOwner !== undefined && memoryRemote.cancelOwner !== undefined)
    memoryRemote.prepareOwner.mockResolvedValue({
      ok: true as const,
      value: {
        id: 'owner-confirm-plan',
        requiresConfirmation: true,
        summary: 'needs confirm',
        before: [],
        after: [],
        command: { kind: 'review' },
      },
    })
    memoryRemote.commitOwner.mockResolvedValue({ ok: true as const, value: { committed: true } })

    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber

    const entry = f.ctx.slots.entries('conversation.session.header.utilities').find(item => item.component === MemoryEntry)
    assert(entry?.inject !== undefined)
    const sessionId = 'root-capsule-review' as SessionId
    const signal = new AbortController().signal
    const injected = Reflect.apply(entry.inject, undefined, [sessionId]) as MemoryEntryInjected & {
      capsuleRuntime?: {
        approveDraft?: (id: string, signal: AbortSignal) => Promise<void>
        rejectDraft?: (id: string, signal: AbortSignal) => Promise<void>
      }
    }
    const capsule = injected.capsuleRuntime
    assert(capsule?.approveDraft !== undefined && capsule.rejectDraft !== undefined)

    await capsule.approveDraft('draft-approve-1', signal)
    expect(memoryRemote.prepareOwner).toHaveBeenCalledWith({
      kind: 'review',
      approveIds: ['draft-approve-1'],
      rejectIds: [],
    }, signal)
    expect(memoryRemote.commitOwner).toHaveBeenCalledWith('owner-confirm-plan', signal)
    expect(f.review).not.toHaveBeenCalled()

    await capsule.rejectDraft('draft-reject-1', signal)
    expect(memoryRemote.prepareOwner).toHaveBeenLastCalledWith({
      kind: 'review',
      approveIds: [],
      rejectIds: ['draft-reject-1'],
    }, signal)
    expect(memoryRemote.commitOwner).toHaveBeenCalledTimes(2)
    expect(f.review).not.toHaveBeenCalled()

    memoryRemote.commitOwner.mockRejectedValueOnce(new Error('commit boom'))
    await expect(capsule.rejectDraft('draft-reject-2', signal)).rejects.toThrow('commit boom')
    expect(memoryRemote.cancelOwner).toHaveBeenCalledWith('owner-confirm-plan', expect.any(AbortSignal))

    delete memoryRemote.prepareOwner
    delete memoryRemote.commitOwner
    await expect(capsule.rejectDraft('draft-reject-3', signal)).rejects.toThrow('memory: reject unavailable')
    expect(f.review).not.toHaveBeenCalled()

    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('prefills the target session composer draft without auto-sending and appends when unsent text exists', async () => {
  const f = await fixture()
  try {
    let liveDraft = ''
    let livePhase = 'plain'
    const setDraft = vi.fn((next: string) => { liveDraft = next })
    const focus = vi.fn()
    const submit = vi.fn()
    const openSession = vi.fn()

    const sessionScope = {
      get: (name: string) => (name === 'conversation'
        ? {
          input: {
            for: () => ({
              state: { getSnapshot: () => ({ draft: liveDraft, phase: livePhase }) },
              setDraft,
              focus,
              submit,
            }),
          },
        }
        : undefined),
    }
    Reflect.set(f.ctx.get('sessions') as object, 'scope', vi.fn(
      (id: string) => (id === 'resume-session-1' ? sessionScope : undefined),
    ))
    f.ctx.provide('uiWorkspace' as never, { openSession } as never)

    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber
    const page = f.ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')
    assert(page !== undefined && page.inject !== undefined)
    const injected = Reflect.apply(page.inject, undefined, []) as {
      companionActions?: { prefillSessionDraft?: (sessionId: SessionId, text: string) => boolean }
    }
    const prefill = injected.companionActions?.prefillSessionDraft
    assert(prefill !== undefined)

    expect(prefill('resume-session-1' as SessionId, '我们接着继续探索「二分查找」吧。')).toBe(true)
    expect(liveDraft).toBe('我们接着继续探索「二分查找」吧。')
    expect(focus).toHaveBeenCalledTimes(1)
    expect(openSession).toHaveBeenCalledWith('resume-session-1')
    expect(submit).not.toHaveBeenCalled()

    // Appends with blank line instead of overwriting unsent user text
    expect(prefill('resume-session-1' as SessionId, '再看看边界条件。')).toBe(true)
    expect(liveDraft).toBe('我们接着继续探索「二分查找」吧。\n\n再看看边界条件。')
    expect(submit).not.toHaveBeenCalled()

    // Declines while composer is mid-submission
    livePhase = 'submitting'
    expect(prefill('resume-session-1' as SessionId, '不应写入')).toBe(false)
    expect(liveDraft).toBe('我们接着继续探索「二分查找」吧。\n\n再看看边界条件。')

    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('prefers sessions.using + conversation.input.requestDraftInitialization (append) for unmounted sessions and never auto-sends', async () => {
  const f = await fixture()
  try {
    const openSession = vi.fn()
    const focus = vi.fn()
    const submit = vi.fn()
    const promptFn = vi.fn()
    let initResult: 'applied' | 'preserved' | 'blocked' = 'applied'
    const requestDraftInitialization = vi.fn(() => initResult)
    const binding = {
      ctx: { id: 'binding-ctx' },
      session: { prompt: promptFn },
    }
    const using = vi.fn(
      async (_id: string, _opts: { source: string }, fn: (ref: { binding: typeof binding }) => unknown) =>
        await fn({ binding }),
    )
    Reflect.set(f.ctx.get('sessions') as object, 'using', using)
    // Target session is NOT mounted via sessions.scope
    Reflect.set(f.ctx.get('sessions') as object, 'scope', vi.fn(() => undefined))
    f.ctx.provide('conversation' as never, {
      input: {
        requestDraftInitialization,
        for: () => ({ focus, submit }),
      },
    } as never)
    f.ctx.provide('uiWorkspace' as never, { openSession } as never)

    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber
    const page = f.ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')
    assert(page !== undefined && page.inject !== undefined)
    const injected = Reflect.apply(page.inject, undefined, []) as {
      companionActions?: { prefillSessionDraft?: (sessionId: SessionId, text: string) => boolean | Promise<boolean> }
    }
    const prefill = injected.companionActions?.prefillSessionDraft
    assert(prefill !== undefined)

    await expect(prefill('unmounted-session-1' as SessionId, '我们接着继续拆解「动态规划」吧。')).resolves.toBe(true)
    expect(using).toHaveBeenCalledWith('unmounted-session-1', { source: 'avenloCompanion' }, expect.any(Function))
    expect(requestDraftInitialization).toHaveBeenCalledWith(binding, {
      prompt: '我们接着继续拆解「动态规划」吧。',
      whenDraftExists: 'append',
    })
    expect(focus).toHaveBeenCalledTimes(1)
    expect(openSession).toHaveBeenCalledWith('unmounted-session-1')
    expect(submit).not.toHaveBeenCalled()
    expect(promptFn).not.toHaveBeenCalled()

    // Returns false and does not open session when composer is blocked
    initResult = 'blocked'
    openSession.mockClear()
    await expect(prefill('unmounted-session-1' as SessionId, '不应写入')).resolves.toBe(false)
    expect(openSession).not.toHaveBeenCalled()
    expect(submit).not.toHaveBeenCalled()

    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('forwards listEscalations and acknowledgeEscalation through companion Remote and degrades safely when absent', async () => {
  const f = await fixture()
  try {
    const listEscalations = vi.fn(async () => ({
      ok: true as const,
      value: [{
        id: 'esc-remote-1',
        sessionId: 'sess-esc',
        kind: 'mandate-expired',
        title: '授权到期',
        detail: '需重新确认',
        severity: 'warning',
        createdAt: 1000,
        updatedAt: 1000,
        occurrences: 1,
        suspended: false,
      }],
    }))
    const acknowledgeEscalation = vi.fn(async () => ({ ok: true as const, value: true }))
    Object.assign(f.ctx.get('remote:avenloCompanion') as object, { listEscalations, acknowledgeEscalation })

    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber
    const entry = f.ctx.slots.entries('conversation.session.header.utilities').find(item => item.component === MemoryEntry)
    assert(entry !== undefined && entry.inject !== undefined)
    const injected: unknown = Reflect.apply(entry.inject, undefined, ['sess-esc' as SessionId])
    assertActions(injected)
    const signal = new AbortController().signal

    const listed = await injected.listEscalations?.(undefined, signal)
    expect(listEscalations).toHaveBeenCalledWith('sess-esc', signal)
    expect(listed).toHaveLength(1)
    expect(listed?.[0]?.id).toBe('esc-remote-1')

    await expect(injected.acknowledgeEscalation?.('esc-remote-1', signal)).resolves.toBe(true)
    expect(acknowledgeEscalation).toHaveBeenCalledWith('esc-remote-1', signal)
    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }

  // Safe fallback when companion Remote is unavailable
  const fallback = await fixture(true)
  try {
    const fiber = fallback.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber
    const entry = fallback.ctx.slots.entries('conversation.session.header.utilities').find(item => item.component === MemoryEntry)
    assert(entry !== undefined && entry.inject !== undefined)
    const injected: unknown = Reflect.apply(entry.inject, undefined, ['sess-none' as SessionId])
    assertActions(injected)
    const signal = new AbortController().signal
    await expect(injected.listEscalations?.('sess-none', signal)).resolves.toEqual([])
    await expect(injected.acknowledgeEscalation?.('esc-missing', signal)).resolves.toBe(false)
    await fiber.dispose()
  } finally { await fallback.ctx.fiber.dispose() }
})

it('wires correctWithIntent to Session Remote and gracefully falls back to legacy correct when omitted', async () => {
  // 1. Remote exposes correctWithIntent -> forwards evolutionIntent & unwraps reply
  const withIntent = await fixture()
  try {
    const correct = vi.fn(async () => ({ ok: true as const, value: { cancelled: false as const } }))
    const correctWithIntent = vi.fn(async () => ({ ok: true as const, value: { cancelled: true as const } }))
    Object.assign(withIntent.ctx.get('remote:avenloMemory') as object, { correct, correctWithIntent })

    const fiber = withIntent.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber
    const entry = withIntent.ctx.slots.entries('conversation.session.header.utilities').find(item => item.component === MemoryEntry)!
    const injected = Reflect.apply(entry.inject!, undefined, ['sess-intent' as SessionId]) as MemoryEntryInjected
    const signal = new AbortController().signal

    const result = await injected.correctWithIntent?.('rec-1' as MemoryId, '状态已更新', '2026-12-31', 'change', signal)
    expect(result).toEqual({ cancelled: true })
    expect(correctWithIntent).toHaveBeenCalledWith('sess-intent', 'rec-1', '状态已更新', '2026-12-31', 'change', signal)
    expect(correct).not.toHaveBeenCalled()
    await fiber.dispose()
  } finally { await withIntent.ctx.fiber.dispose() }

  // 2. Remote omits correctWithIntent -> falls back cleanly to legacy correct
  const legacyOnly = await fixture()
  try {
    const correct = vi.fn(async () => ({ ok: true as const, value: { cancelled: false as const } }))
    Object.assign(legacyOnly.ctx.get('remote:avenloMemory') as object, { correct })

    const fiber = legacyOnly.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber
    const entry = legacyOnly.ctx.slots.entries('conversation.session.header.utilities').find(item => item.component === MemoryEntry)!
    const injected = Reflect.apply(entry.inject!, undefined, ['sess-legacy' as SessionId]) as MemoryEntryInjected
    const signal = new AbortController().signal

    await expect(injected.correctWithIntent?.('rec-2' as MemoryId, '纠正错别字', undefined, 'correct', signal)).resolves.toEqual({
      cancelled: false,
    })
    expect(correct).toHaveBeenCalledWith('sess-legacy', 'rec-2', '纠正错别字', undefined, signal)
    await fiber.dispose()
  } finally { await legacyOnly.ctx.fiber.dispose() }
})

it('wires global growth evolution and auto-evolution RPCs via getOptionalMethod with legacy all-session fallback', async () => {
  // 1. New host with requestGlobalGrowthEvolution & setGlobalGrowthAutoEvolution
  const modern = await fixture()
  try {
    const requestGlobalGrowthEvolution = vi.fn(async () => ({
      ok: true as const,
      value: { added: 2, traits: ['t1', 't2'], scope: 'all' as const },
    }))
    const setGlobalGrowthAutoEvolution = vi.fn(async () => ({
      ok: true as const,
      value: { enabled: false, everyTurns: 45 },
    }))
    Object.assign(modern.ctx.get('remote:avenloCompanion') as object, {
      requestGlobalGrowthEvolution,
      setGlobalGrowthAutoEvolution,
    })

    const fiber = modern.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber
    const page = modern.ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')!
    const injected = Reflect.apply(page.inject!, undefined, []) as {
      companionActions?: MemoryOwnerInjected['companionActions']
    }
    const signal = new AbortController().signal

    await expect(injected.companionActions?.evolveGrowthGlobal?.(signal)).resolves.toEqual({
      added: 2,
      traits: ['t1', 't2'],
      scope: 'all',
    })
    expect(requestGlobalGrowthEvolution).toHaveBeenCalledWith(signal)
    expect(modern.requestGrowthEvolution).not.toHaveBeenCalled()

    await injected.companionActions?.setGrowthAutoEvolution?.(false, 45, signal)
    expect(setGlobalGrowthAutoEvolution).toHaveBeenCalledWith(false, 45, signal)
    await fiber.dispose()
  } finally { await modern.ctx.fiber.dispose() }

  // 2. Older host without requestGlobalGrowthEvolution falls back to requestGrowthEvolution(sessionId, 'all', signal)
  const legacy = await fixture()
  try {
    const fiber = legacy.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber
    const entry = legacy.ctx.slots.entries('conversation.session.header.utilities').find(item => item.component === MemoryEntry)!
    const injected = Reflect.apply(entry.inject!, undefined, ['legacy-root' as SessionId]) as MemoryEntryInjected
    const signal = new AbortController().signal

    await injected.companionActions?.evolveGrowthGlobal?.(signal)
    expect(legacy.requestGrowthEvolution).toHaveBeenCalledWith('legacy-root', 'all', signal)
    await expect(injected.companionActions?.setGrowthAutoEvolution?.(true, 30, signal)).rejects.toThrow(
      'setGlobalGrowthAutoEvolution is unavailable',
    )
    await fiber.dispose()
  } finally { await legacy.ctx.fiber.dispose() }
})

it('wires assembled QQ remote bridge and pane component into companionActions and syncs panic silence', async () => {
  const f = await fixture()
  try {
    const setSilent = vi.fn(async () => ({ ok: true as const, value: { silent: true } }))
    Object.assign(f.ctx.get('remote:avenloCompanion') as object, { setSilent })
    const triggerPanicSilent = vi.fn(async () => ({
      ok: true as const,
      value: {
        ok: true as const,
        value: {
          silent: true as const,
          activeDeliveryTarget: 'silent' as const,
          triggeredAtMs: 1_700_000_000_000,
          elapsedMs: 1,
          eventName: 'avenlo/silent-changed' as const,
        },
      },
    }))
    f.ctx.provide('remote:avenloQq' as never, {
      getOverview: vi.fn(async () => ({ ok: true as const, value: { ok: true as const, value: {} } })),
      triggerPanicSilent,
    } as never)

    const fiber = f.ctx.plugin({
      inject: [...inject],
      apply: ctx => mountMemoryUi(ctx, contributions, { createQqRemoteBridge, QqCompanionPane }),
    })
    await fiber

    const page = f.ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')!
    const injected = Reflect.apply(page.inject!, undefined, []) as Pick<MemoryOwnerInjected, 'companionActions'>
    expect(injected.companionActions?.qqPane).toBe(QqCompanionPane)
    expect(injected.companionActions?.qqRemote).toBeDefined()

    const panicRes = await injected.companionActions!.qqRemote!.triggerPanicSilent()
    expect(panicRes.ok).toBe(true)
    expect(triggerPanicSilent).toHaveBeenCalledTimes(1)
    expect(setSilent).toHaveBeenCalledWith(true)

    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('treats omitted autoScheduleEnabled in getLifeHeroSnapshot as true and preserves explicit false', async () => {
  const f = await fixture()
  try {
    const getLifeHeroSnapshot = vi.fn()
      .mockResolvedValueOnce({
        ok: true as const,
        value: {
          name: '大肥鱼',
          silent: false,
          moodLabel: '平静',
          vitals: { hunger: 0.2, thirst: 0.2, sleepiness: 0.2, label: '不错' },
          ambientNow: { simulated: true, activity: '编码', location: '书桌', start: '09:00', end: '10:00', resting: 'awake', duePromises: [], timeline: [], summary: '编码' },
          relationship: { stageId: 'partner', stageLabel: '并肩搭子', progressPercent: 40, companionDays: 5, promisesKept: 1, milestones: [], toneHint: '自然', score: 0.5 },
          diaryHour: 23,
          vibePreset: 'normal-buddy',
        },
      })
      .mockResolvedValueOnce({
        ok: true as const,
        value: {
          name: '大肥鱼',
          silent: false,
          moodLabel: '平静',
          vitals: { hunger: 0.2, thirst: 0.2, sleepiness: 0.2, label: '不错' },
          ambientNow: { simulated: true, activity: '编码', location: '书桌', start: '09:00', end: '10:00', resting: 'awake', duePromises: [], timeline: [], summary: '编码' },
          relationship: { stageId: 'partner', stageLabel: '并肩搭子', progressPercent: 40, companionDays: 5, promisesKept: 1, milestones: [], toneHint: '自然', score: 0.5 },
          autoScheduleEnabled: false,
          diaryHour: 23,
          vibePreset: 'normal-buddy',
        },
      })
    Object.assign(f.ctx.get('remote:avenloCompanion') as object, { getLifeHeroSnapshot })

    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber

    const page = f.ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')!
    const injected = Reflect.apply(page.inject!, undefined, []) as Pick<MemoryOwnerInjected, 'companionActions'>
    const sig = new AbortController().signal

    const omittedSnap = await injected.companionActions!.getLifeHeroSnapshot!(sig)
    expect(omittedSnap.autoScheduleEnabled).toBe(true)

    const disabledSnap = await injected.companionActions!.getLifeHeroSnapshot!(sig)
    expect(disabledSnap.autoScheduleEnabled).toBe(false)

    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('wires both muteMemoryForSession and unmuteMemoryForSession on MemoryToolChip tool views', async () => {
  const f = await fixture()
  try {
    const muteRecordForSession = vi.fn(async () => ({ ok: true as const, value: { mutedIds: ['mem-1'] } }))
    const unmuteRecordForSession = vi.fn(async () => ({ ok: true as const, value: { mutedIds: [] } }))
    Object.assign(f.ctx.get('remote:avenloMemory') as object, { muteRecordForSession, unmuteRecordForSession })

    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber

    const searchEntry = f.ctx.slots.entriesOfSlot('tool.call.toolview').find(entry => entry.options.key === 'avenlo_memory_search')
    expect(searchEntry).toBeDefined()
    const sid = 'sess-mute-rt' as SessionId
    const signal = new AbortController().signal
    const injected = Reflect.apply(searchEntry!.inject!, undefined, [sid]) as {
      muteMemoryForSession: (sessionId: SessionId, memoryId: string, signal: AbortSignal) => Promise<void>
      unmuteMemoryForSession: (sessionId: SessionId, memoryId: string, signal: AbortSignal) => Promise<void>
    }
    await injected.muteMemoryForSession(sid, 'mem-1', signal)
    await injected.unmuteMemoryForSession(sid, 'mem-1', signal)
    expect(muteRecordForSession).toHaveBeenCalledWith(sid, 'mem-1', signal)
    expect(unmuteRecordForSession).toHaveBeenCalledWith(sid, 'mem-1', signal)

    await fiber.dispose()
  } finally { await f.ctx.fiber.dispose() }
})

it('skips initial frame 0 in subscribeChanges, reconnects with backoff after stream drop, and attaches late companion remote', async () => {
  vi.useFakeTimers()
  const f = await fixture(true)
  try {
    let memoryAttempt = 0
    const watchChanges = vi.fn((sig: AbortSignal) => (async function* () {
      memoryAttempt += 1
      if (memoryAttempt === 1) {
        yield 0
        throw new Error('memory stream interrupted')
      }
      yield 1
      await new Promise<void>((resolve) => { sig.addEventListener('abort', () => { resolve() }, { once: true }) })
    })())
    const watchSettingsChanges = vi.fn((sig: AbortSignal) => (async function* () {
      yield 0
      yield 2
      await new Promise<void>((resolve) => { sig.addEventListener('abort', () => { resolve() }, { once: true }) })
    })())
    Object.assign(f.ctx.get('remote:avenloMemory') as object, { watchChanges })

    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber

    const page = f.ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')!
    const injected = Reflect.apply(page.inject!, undefined, []) as Pick<MemoryOwnerInjected, 'subscribeChanges'>
    const scopes: (string | undefined)[] = []
    const controller = new AbortController()
    injected.subscribeChanges!((scope) => { scopes.push(scope) }, controller.signal)

    // Initial frame 0 from memory does NOT trigger a redundant refresh
    await vi.advanceTimersByTimeAsync(0)
    expect(scopes).toEqual([])

    // Backoff reconnect after drop emits revision 1 -> triggers memory refresh
    await vi.advanceTimersByTimeAsync(1_000)
    expect(watchChanges).toHaveBeenCalledTimes(2)
    expect(scopes).toEqual(['memory'])

    // Late-mounted remote:avenloCompanion attaches automatically, skips initial 0, fires on 2
    f.ctx.provide('remote:avenloCompanion', {
      persona: vi.fn(),
      watchSettingsChanges,
      watchLifestyle: vi.fn(async function* () {}),
    } as never)
    await vi.advanceTimersByTimeAsync(0)
    expect(watchSettingsChanges).toHaveBeenCalledTimes(1)
    expect(scopes).toEqual(['memory', 'companion'])

    controller.abort()
    await fiber.dispose()
  } finally {
    vi.useRealTimers()
    await f.ctx.fiber.dispose()
  }
})

it('stops subscribeChanges immediately on deterministic auth/permission errors and caps transient retries', async () => {
  vi.useFakeTimers()
  const f = await fixture(true)
  try {
    let mode: 'auth' | 'transient' = 'auth'
    const watchChanges = vi.fn((_sig: AbortSignal) => (async function* () {
      if (mode === 'auth') {
        throw new RemoteError('avenlo-memory/read-failed', '401 Unauthorized', {})
      }
      throw new Error('transient socket reset')
    })())
    Object.assign(f.ctx.get('remote:avenloMemory') as object, { watchChanges })

    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber

    const page = f.ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')!
    const injected = Reflect.apply(page.inject!, undefined, []) as Pick<MemoryOwnerInjected, 'subscribeChanges'>

    const authController = new AbortController()
    injected.subscribeChanges!(() => {}, authController.signal)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(watchChanges).toHaveBeenCalledTimes(1)
    authController.abort()

    watchChanges.mockClear()
    mode = 'transient'
    const transientController = new AbortController()
    injected.subscribeChanges!(() => {}, transientController.signal)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(watchChanges).toHaveBeenCalledTimes(8)
    transientController.abort()

    await fiber.dispose()
  } finally {
    vi.useRealTimers()
    await f.ctx.fiber.dispose()
  }
})

it('gates optional companion and QQ remote mounts using pluginInventory exact root module names', async () => {
  // Mirror createTypertRemoteInfo() whose package/descriptors live on prototype getters.
  class PrototypeRemoteInfo implements TypertRemoteContribution {
    constructor(
      private readonly pkg: string,
      private readonly list: TypertRemoteContribution['descriptors'],
    ) {}
    get package(): string { return this.pkg }
    get descriptors(): TypertRemoteContribution['descriptors'] { return this.list }
  }
  const allContributions: TypertRemoteContribution[] = [
    contributions[0]!,
    new PrototypeRemoteInfo('@deepseek-ai/dsh-avenlo-companion', [
      { id: 'c1', service: 'avenloCompanionUi', namespace: 'avenloCompanion', method: 'globalCurrent', parameters: [], result: { mode: 'none' } },
      { id: 'u1', service: 'avenloTokenUsageUi', namespace: 'avenloTokenUsage', method: 'getOverview', parameters: [], result: { mode: 'none' } },
    ] as never),
    new PrototypeRemoteInfo('@deepseek-ai/dsh-avenlo-qq', []),
  ]
  const mountedNamespaces: string[] = []
  const mountCalls: string[] = []
  const makeCtx = (entries: readonly { entryId: string; moduleName: string; enabled: boolean; fiberPhase: string }[]) => {
    const ctx = new Context()
    ctx.provide('sessions', { binding: vi.fn(), subagentAddress: vi.fn() } as never)
    ctx.provide('remote:pluginInventory' as never, {
      list: vi.fn(async () => ({ ok: true as const, value: { entries } })),
    } as never)
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount(contribution: TypertRemoteContribution) {
        if (typeof contribution.package !== 'string' || contribution.package.length === 0) {
          throw new Error('typert: Remote package name must be a non-empty string')
        }
        mountCalls.push(contribution.package)
        for (const desc of contribution.descriptors) mountedNamespaces.push(desc.namespace)
        return async () => {}
      }
    }
    new Remote()
    ctx.provide('remote:avenloMemory', { review: vi.fn(), overview: vi.fn(), ownerOverview: vi.fn(), prepareOwner: vi.fn(), commitOwner: vi.fn(), cancelOwner: vi.fn() })
    ctx.provide('locale', new LocaleRuntime(ctx))
    class Resources extends Service {
      constructor() { super(ctx, 'resources') }
      register = vi.fn(() => () => {})
    }
    new Resources()
    return ctx
  }

  // Slim core: only companion subpaths (/adaptive-routing and /token-usage) are active on Host
  const coreCtx = makeCtx([
    { entryId: 'memory', moduleName: '@deepseek-ai/dsh-avenlo-memory', enabled: true, fiberPhase: 'active' },
    { entryId: 'adaptive', moduleName: '@deepseek-ai/dsh-avenlo-companion/adaptive-routing', enabled: true, fiberPhase: 'active' },
    { entryId: 'usage', moduleName: '@deepseek-ai/dsh-avenlo-companion/token-usage', enabled: true, fiberPhase: 'active' },
  ])
  try {
    await coreCtx.plugin(SlotRegistry)
    coreCtx.slots.register({ name: 'root', children: {
      'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
      main: { kind: 'keyed', scope: 'root' }, 'sidebar.panellist': { kind: 'list', scope: 'root' },
      'tool.call.toolview': { kind: 'keyed', scope: 'session' },
    } } as never, () => null)
    const fiber = coreCtx.plugin({
      inject: [...inject],
      apply: ctx => mountMemoryUi(ctx, allContributions, { createQqRemoteBridge, QqCompanionPane }),
    })
    await fiber
    expect(mountCalls).toEqual(['@deepseek-ai/dsh-avenlo-memory', '@deepseek-ai/dsh-avenlo-companion'])
    expect(mountedNamespaces).toEqual(['avenloTokenUsage'])
    const page = coreCtx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')!
    const injected = Reflect.apply(page.inject!, undefined, [])
    expect(injected.companionActions).toBeUndefined()
    const nav = coreCtx.slots.entriesOfSlot('sidebar.panellist').find(entry => entry.options.id === 'avenlo-companion')!
    const label = nav.options.label
    assert(typeof label === 'function')
    expect(label()).toBe(coreCtx.locale.getSnapshot().active === 'zh' ? '记忆本' : 'Memory')
    await fiber.dispose()
  } finally { await coreCtx.fiber.dispose() }

  // Full extension profile: root companion and QQ packages enabled -> both mount cleanly
  mountCalls.length = 0
  const fullCtx = makeCtx([
    { entryId: 'memory', moduleName: '@deepseek-ai/dsh-avenlo-memory', enabled: true, fiberPhase: 'active' },
    { entryId: 'companion', moduleName: '@deepseek-ai/dsh-avenlo-companion', enabled: true, fiberPhase: 'active' },
    { entryId: 'qq', moduleName: '@deepseek-ai/dsh-avenlo-qq', enabled: true, fiberPhase: 'active' },
  ])
  fullCtx.provide('remote:avenloCompanion', { persona: vi.fn() } as never)
  try {
    await fullCtx.plugin(SlotRegistry)
    fullCtx.slots.register({ name: 'root', children: {
      'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
      main: { kind: 'keyed', scope: 'root' }, 'sidebar.panellist': { kind: 'list', scope: 'root' },
      'tool.call.toolview': { kind: 'keyed', scope: 'session' },
    } } as never, () => null)
    const fiber = fullCtx.plugin({
      inject: [...inject],
      apply: ctx => mountMemoryUi(ctx, allContributions, { createQqRemoteBridge, QqCompanionPane }),
    })
    await fiber
    expect(mountCalls).toEqual([
      '@deepseek-ai/dsh-avenlo-memory',
      '@deepseek-ai/dsh-avenlo-companion',
      '@deepseek-ai/dsh-avenlo-qq',
    ])
    const page = fullCtx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')!
    const injected = Reflect.apply(page.inject!, undefined, [])
    const actions = injected.companionActions as { readonly qqPane?: unknown } | undefined
    expect(actions?.qqPane).toBe(QqCompanionPane)
    await fiber.dispose()
  } finally { await fullCtx.fiber.dispose() }
})

it('routes sessionless escape-hatch window reactions to enqueueStudyEscapeHatch and cancels event only when accepted', async () => {
  const win = new EventTarget()
  vi.stubGlobal('window', win)
  const f = await fixture()
  try {
    const enqueueStudyEscapeHatch = vi.fn(async () => ({ ok: true as const, value: { id: 'card-1' } }))
    Object.assign(f.ctx.get('remote:avenloMemory') as object, { enqueueStudyEscapeHatch })

    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber

    // 1. Accepted sessionless escape hatch -> calls owner RPC and marks event defaultPrevented
    const acceptedEvent = new CustomEvent(AVENLO_EXPLAIN_REACTION_EVENT, {
      cancelable: true,
      detail: {
        kind: 'confused',
        topic: 'Bayes theorem',
        detail: 'Posterior update formula',
        escapeHatch: true,
        sourceRef: { libraryId: 'lib-1', path: 'notes/bayes.md', page: 4 },
      },
    })
    win.dispatchEvent(acceptedEvent)
    expect(acceptedEvent.defaultPrevented).toBe(true)
    expect(enqueueStudyEscapeHatch).toHaveBeenCalledTimes(1)
    expect(enqueueStudyEscapeHatch).toHaveBeenCalledWith(
      {
        topic: 'Bayes theorem',
        detail: 'Posterior update formula',
        sourceRef: { libraryId: 'lib-1', path: 'notes/bayes.md', page: 4 },
      },
      expect.any(AbortSignal),
    )

    // 2. Non-escape-hatch reaction without sessionId -> rejected, defaultPrevented stays false
    const rejectedEvent = new CustomEvent(AVENLO_EXPLAIN_REACTION_EVENT, {
      cancelable: true,
      detail: { kind: 'confused', topic: 'Unscoped topic' },
    })
    win.dispatchEvent(rejectedEvent)
    expect(rejectedEvent.defaultPrevented).toBe(false)
    expect(enqueueStudyEscapeHatch).toHaveBeenCalledTimes(1)

    await fiber.dispose()
  } finally {
    vi.unstubAllGlobals()
    await f.ctx.fiber.dispose()
  }
})

it('reports true async onAck persistence receipts for sessionless and with-session escape hatches and clears dedup on failure', async () => {
  type Ack = { readonly ok: boolean; readonly error?: string }
  const win = new EventTarget()
  vi.stubGlobal('window', win)
  const f = await fixture()
  try {
    const enqueueStudyEscapeHatch = vi.fn()
      .mockResolvedValueOnce({
        ok: false as const,
        error: new RemoteError('avenlo-memory/read-failed', 'memory: 拒绝保存密钥', {}),
      })
      .mockResolvedValueOnce({ ok: true as const, value: { recordId: 'card-ok' } })
    const recordExplainReaction = vi.fn()
      .mockResolvedValueOnce({
        ok: false as const,
        error: new RemoteError('avenlo-memory/read-failed', 'memory: 拒绝保存敏感内容', {}),
      })
      .mockResolvedValueOnce({ ok: true as const, value: { updatedRecordId: 'card-s1', queuedCue: false } })
    Object.assign(f.ctx.get('remote:avenloMemory') as object, { enqueueStudyEscapeHatch, recordExplainReaction })

    const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountMemoryUi(ctx, contributions) })
    await fiber

    const dispatchWithAck = async (detail: Record<string, unknown>): Promise<{ prevented: boolean; ack?: Ack | undefined }> => {
      let ackPromise: Promise<Ack> | undefined
      const ev = new CustomEvent(AVENLO_EXPLAIN_REACTION_EVENT, {
        cancelable: true,
        detail: { ...detail, onAck: (promise: Promise<Ack>) => { ackPromise = promise } },
      })
      win.dispatchEvent(ev)
      const ack = ackPromise === undefined ? undefined : await ackPromise
      return { prevented: ev.defaultPrevented, ack }
    }

    // Sessionless failure returns { ok: false, error } and releases dedup for immediate retry
    const first = await dispatchWithAck({ kind: 'confused', topic: 'Retry topic', escapeHatch: true })
    expect(first.prevented).toBe(true)
    expect(first.ack).toEqual({ ok: false, error: 'memory: 拒绝保存密钥' })

    const retried = await dispatchWithAck({ kind: 'confused', topic: 'Retry topic', escapeHatch: true })
    expect(retried.prevented).toBe(true)
    expect(retried.ack).toEqual({ ok: true })
    expect(enqueueStudyEscapeHatch).toHaveBeenCalledTimes(2)
    expect(enqueueStudyEscapeHatch.mock.calls[0]?.[0]).not.toHaveProperty('onAck')

    // With-session escape hatch returns real RemoteResult receipt and releases dedup on failure
    const sessFail = await dispatchWithAck({ sessionId: 'sess-ack', kind: 'confused', topic: 'Session topic', escapeHatch: true })
    expect(sessFail.prevented).toBe(true)
    expect(sessFail.ack).toEqual({ ok: false, error: 'memory: 拒绝保存敏感内容' })

    const sessOk = await dispatchWithAck({ sessionId: 'sess-ack', kind: 'confused', topic: 'Session topic', escapeHatch: true })
    expect(sessOk.prevented).toBe(true)
    expect(sessOk.ack).toEqual({ ok: true })
    expect(recordExplainReaction).toHaveBeenCalledTimes(2)
    expect(recordExplainReaction.mock.calls[0]?.[1]).not.toHaveProperty('onAck')

    // Missing recordExplainReaction method reports { ok: false } instead of faking success
    delete (f.ctx.get('remote:avenloMemory') as Record<string, unknown>).recordExplainReaction
    const missing = await dispatchWithAck({ sessionId: 'sess-ack', kind: 'confused', topic: 'Missing RPC topic', escapeHatch: true })
    expect(missing.prevented).toBe(true)
    expect(missing.ack?.ok).toBe(false)
    expect(missing.ack?.error).toContain('recordExplainReaction unavailable')

    await fiber.dispose()
  } finally {
    vi.unstubAllGlobals()
    await f.ctx.fiber.dispose()
  }
})
