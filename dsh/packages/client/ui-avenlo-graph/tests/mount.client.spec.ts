import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import graphRemote from '@deepseek-ai/dsh-avenlo-graph/remote'
import type { GraphFileWriteEvent, GraphSelectionState } from '@deepseek-ai/dsh-avenlo-graph/types'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { RemoteResult, RemoteStreamHandle, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it, vi } from 'vitest'
import { ExecutionGraphButton } from '../src/client/ExecutionGraphButton.tsx'
import { ExecutionGraphTab } from '../src/client/ExecutionGraphTab.tsx'
import { GraphButton } from '../src/client/GraphButton.tsx'
import { GraphIcon } from '../src/client/GraphIcon.tsx'
import { GraphPanel } from '../src/client/GraphPanel.tsx'
import { GraphSelectionChip } from '../src/client/GraphSelectionChip.tsx'
import { GraphTab } from '../src/client/GraphTab.tsx'
import { HotInjectDock } from '../src/client/HotInjectDock.tsx'
import * as graphUi from '../src/client/index.ts'
import type { GraphSelectionRemote } from '../src/client/selection-remote.ts'
import { draftInSession } from '../src/client/session-send.ts'
import { getPendingDistillContext, resetPendingDistillContexts } from '../src/client/distill-context.ts'
import { getGraphSessionStore, resetGraphSessionStores } from '../src/client/session-store.ts'

function writeStream(signal: AbortSignal) {
  const queue: (GraphFileWriteEvent | null)[] = []
  let wake: (() => void) | undefined
  let ended = false
  return {
    signal,
    push(event: GraphFileWriteEvent | null) { queue.push(event); wake?.() },
    close() { ended = true; wake?.() },
    send(_item: never): void {},
    end(): void {},
    dispose(): void {},
    async *[Symbol.asyncIterator]() {
      const stop = () => { wake?.() }
      signal.addEventListener('abort', stop, { once: true })
      try {
        while (!signal.aborted && !ended) {
          if (queue.length > 0) yield queue.shift()!
          else await new Promise<void>((resolve) => { wake = resolve })
        }
      } finally { signal.removeEventListener('abort', stop) }
    },
  }
}

function graphWrite(filePath: string, label: string, hash: string, updatedAt = 1) {
  return {
    event: { filePath, sha256: hash.repeat(64), updatedAt },
    text: JSON.stringify({ format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'model', label, x: 20, y: 30 }], edges: [] }),
  }
}

function emptyStream(): RemoteStreamHandle<GraphSelectionState | null, never> {
  return {
    send(_item: never): void {},
    end(): void {},
    dispose(): void {},
    async *[Symbol.asyncIterator]() {
      yield null
    },
  }
}

function assertSelectionInjected(value: unknown): asserts value is { selection: GraphSelectionRemote } {
  assert(typeof value === 'object' && value !== null)
  assert('selection' in value && typeof value.selection === 'object' && value.selection !== null)
}

async function createFixture(options?: { failLocaleBind?: boolean }) {
  const ctx = new Context()
  const events: string[] = []
  const mountedPackages: string[] = []

  const update = vi.fn(async (_sessionId: string, _state: GraphSelectionState): Promise<RemoteResult<void>> => ({
    ok: true,
    value: undefined,
  }))
  const clear = vi.fn(async (_sessionId: string): Promise<RemoteResult<void>> => ({
    ok: true,
    value: undefined,
  }))
  const current = vi.fn(async (_sessionId: string): Promise<RemoteResult<GraphSelectionState | null>> => ({
    ok: true,
    value: null,
  }))
  const watch = vi.fn((_sessionId: string) => emptyStream())
  const streams = new Map<string, ReturnType<typeof writeStream>[]>()
  const watchWrites = vi.fn((sessionId: string, signal: AbortSignal = new AbortController().signal) => {
    const stream = writeStream(signal)
    streams.set(sessionId, [...(streams.get(sessionId) ?? []), stream])
    return stream
  })
  const readGraph = vi.fn<GraphSelectionRemote['readGraph']>()

  class AvenloGraphNamespace extends Service {
    readonly update = update
    readonly clear = clear
    readonly current = current
    readonly watch = watch
    readonly watchWrites = watchWrites
    readonly readGraph = readGraph
    constructor(owner: Context) {
      super(owner, 'remote.avenloGraph')
    }
  }

  class Remote extends Service {
    constructor() {
      super(ctx, 'remote')
    }
    async $mount(contribution: TypertRemoteContribution) {
      mountedPackages.push(contribution.package)
      events.push(`mount:${contribution.package}`)
      const nsFiber = ctx.plugin({
        name: 'remote.avenloGraph',
        apply(subCtx) {
          new AvenloGraphNamespace(subCtx)
        },
      })
      await nsFiber
      return async () => {
        events.push(`dispose:${contribution.package}`)
        await nsFiber.dispose()
      }
    }
  }

  new Remote()
  const locale = new LocaleRuntime(ctx)
  if (options?.failLocaleBind) {
    vi.spyOn(locale, 'bind').mockImplementation(() => {
      throw new Error('locale bind failed')
    })
  }
  ctx.provide('locale', locale)
  const sessionPrompt = vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } }))
  type FakeSessionRef = { binding: { session: { prompt: typeof sessionPrompt } } }
  type SessionRow = { id: SessionId; parentId?: SessionId; origin?: 'subagent'; retainedBy: { mainView?: number }; running: boolean }
  const sessionListeners = new Set<() => void>()
  let byId: Record<string, SessionRow> = {}
  const setSessions = (rows: readonly SessionRow[]) => {
    byId = Object.fromEntries(rows.map(row => [row.id, row]))
    for (const listener of sessionListeners) listener()
  }
  ctx.provide('sessions', {
    list: {
      getSnapshot: () => ({ byId }),
      subscribe(listener: () => void) {
        sessionListeners.add(listener)
        return () => { sessionListeners.delete(listener) }
      },
    },
    using: vi.fn(async (_id: string, _opts: object, fn: (ref: FakeSessionRef) => Promise<void>) => {
      await fn({ binding: { session: { prompt: sessionPrompt } } })
    }),
  } as never)
  ctx.provide('uiSession', { adapter: { current: {
    getSnapshot: () => ({ key: undefined, hooks: {}, keyedHooks: {}, props: {} }),
    subscribe: () => () => {},
  } } } as never)
  const openTab = vi.fn()
  let foreground: SessionId | undefined
  const foregroundListeners = new Set<() => void>()
  const focus = (id?: SessionId) => { foreground = id; for (const listener of foregroundListeners) listener() }
  ctx.provide('sidebarRight', { openTab, mounted: {
    getSnapshot: () => foreground,
    subscribe(listener: () => void) { foregroundListeners.add(listener); return () => { foregroundListeners.delete(listener) } },
  } } as never)
  const registerTabType = vi.fn(() => {
    events.push('register:tab-type')
    return () => {
      events.push('dispose:tab-type')
    }
  })
  ctx.provide('sidebarRightTabs', { register: registerTabType } as never)

  await ctx.plugin(SlotRegistry)
  ctx.slots.register({
    name: 'root',
    children: {
      'sidebar.right.pane.tab': { kind: 'keyed', scope: 'session' },
      main: { kind: 'keyed', scope: 'root' },
      'sidebar.panellist': { kind: 'list', scope: 'root' },
      'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
      'conversation.input.left': { kind: 'list', scope: 'session' },
      'conversation.composer.dock': { kind: 'list', scope: 'session' },
    },
  } as never, () => null)

  return {
    ctx,
    events,
    mountedPackages,
    openTab,
    registerTabType,
    sessionPrompt,
    streams,
    focus,
    setSessions,
    remoteCalls: { update, clear, current, watch, watchWrites, readGraph },
  }
}

describe('ui-avenlo-graph Cordis mount and remote.avenloGraph injection', () => {
  it('rejects an in-place edit draft when the mounted Composer is busy', async () => {
    const f = await createFixture()
    const requestDraftInitialization = vi.fn(() => 'blocked')
    f.ctx.provide('conversation', { input: {
      requestDraftInitialization, for: () => ({ focus() {} }),
    } } as never)
    try {
      await f.ctx.plugin(graphUi)
      await vi.waitFor(() => { expect(f.registerTabType).toHaveBeenCalledTimes(2) })
      await expect(draftInSession('edit-draft', 'Edit instructions', { allowSendFallback: false })).rejects.toThrow(/composer.*draft/u)
      expect(requestDraftInitialization).toHaveBeenCalledOnce()
      expect(f.sessionPrompt).not.toHaveBeenCalled()
    } finally { await f.ctx.fiber.dispose() }
  })

  it('mounts graphRemote, injects remote.avenloGraph for slot callbacks without throwing, and disposes in reverse order', async () => {
    const f = await createFixture()
    try {
      const fiber = f.ctx.plugin(graphUi)
      await fiber
      await vi.waitFor(() => {
        expect(f.events).toEqual([
          `mount:${graphRemote.package}`,
          'register:tab-type',
          'register:tab-type',
        ])
      })

      expect(f.mountedPackages).toEqual([graphRemote.package])

      // Verify our fixture enforces real Cordis injection rules: reading ctx.remote.avenloGraph
      // from a fiber that only injected ['remote'] throws "cannot get property \"remote.avenloGraph\" without inject".
      let uninjectedError: unknown
      const probe = f.ctx.plugin({
        inject: ['remote'],
        apply(probeCtx) {
          try {
            void probeCtx.remote.avenloGraph
          } catch (error) {
            uninjectedError = error
          }
        },
      })
      await probe
      await probe.dispose()
      expect(uninjectedError).toBeInstanceOf(Error)
      expect((uninjectedError as Error).message).toContain('cannot get property "remote.avenloGraph" without inject')

      // Verify GraphTab, GraphPanel, and GraphSelectionChip slot inject() callbacks succeed without throwing.
      const tabEntry = f.ctx.slots.entriesOfSlot('sidebar.right.pane.tab')
        .find(entry => entry.component === GraphTab)
      expect(tabEntry).toBeDefined()
      const tabInjected: unknown = Reflect.apply(tabEntry!.inject!, undefined, [])
      assertSelectionInjected(tabInjected)

      const panelEntry = f.ctx.slots.entriesOfSlot('main')
        .find(entry => entry.component === GraphPanel)
      expect(panelEntry).toBeDefined()
      const panelInjected: unknown = Reflect.apply(panelEntry!.inject!, undefined, [])
      assertSelectionInjected(panelInjected)

      const chipEntry = f.ctx.slots.entries('conversation.input.left')
        .find(entry => entry.component === GraphSelectionChip)
      expect(chipEntry).toBeDefined()
      const chipInjected: unknown = Reflect.apply(chipEntry!.inject!, undefined, [])
      assertSelectionInjected(chipInjected)

      // Verify injected selection is an explicit wrapper that does NOT leak Cordis Service internals.
      expect(Object.hasOwn(tabInjected.selection, 'ctx')).toBe(false)
      expect(Object.hasOwn(tabInjected.selection, 'name')).toBe(false)
      expect('ctx' in tabInjected.selection).toBe(false)
      expect('name' in tabInjected.selection).toBe(false)

      // Verify injected selection methods delegate to the mounted remote.avenloGraph service.
      await tabInjected.selection.clear('session-1')
      await panelInjected.selection.current?.('session-1')
      chipInjected.selection.watch('session-1')
      expect(f.remoteCalls.clear).toHaveBeenCalledWith('session-1')
      expect(f.remoteCalls.current).toHaveBeenCalledWith('session-1')
      expect(f.remoteCalls.watch).toHaveBeenCalledWith('session-1')

      // Verify header/input GraphButton and sidebar GraphIcon registrations.
      const headerButton = f.ctx.slots.entries('conversation.session.header.utilities')
        .find(entry => entry.component === GraphButton)
      expect(headerButton).toBeDefined()
      expect(headerButton?.options.order).toBe(-7)
      const buttonInjected = Reflect.apply(headerButton!.inject!, undefined, []) as { openGraph(): void; t(key: 'title'): string }
      buttonInjected.openGraph()
      expect(f.openTab).toHaveBeenCalledWith('avenlo-graph')
      expect(typeof buttonInjected.t('title')).toBe('string')

      const navIcon = f.ctx.slots.entriesOfSlot('sidebar.panellist')
        .find(entry => entry.component === GraphIcon)
      expect(navIcon).toBeDefined()

      // Verify ExecutionGraphTab, ExecutionGraphButton, and HotInjectDock registrations coexist cleanly.
      const execTabEntry = f.ctx.slots.entriesOfSlot('sidebar.right.pane.tab')
        .find(entry => entry.component === ExecutionGraphTab)
      expect(execTabEntry).toBeDefined()
      const execHeaderButton = f.ctx.slots.entries('conversation.session.header.utilities')
        .find(entry => entry.component === ExecutionGraphButton)
      expect(execHeaderButton).toBeDefined()
      expect(execHeaderButton?.options.order).toBe(-6)
      const execButtonInjected = Reflect.apply(execHeaderButton!.inject!, undefined, []) as { openExecutionGraph(): void }
      execButtonInjected.openExecutionGraph()
      expect(f.openTab).toHaveBeenCalledWith('avenlo-execution-graph')
      const hotInjectEntry = f.ctx.slots.entries('conversation.composer.dock')
        .find(entry => entry.component === HotInjectDock)
      expect(hotInjectEntry).toBeDefined()

      // Dispose plugin and verify reverse-order teardown and full slot withdrawal.
      await fiber.dispose()
      expect(f.ctx.slots.entriesOfSlot('sidebar.right.pane.tab').some(entry => entry.component === GraphTab)).toBe(false)
      expect(f.ctx.slots.entriesOfSlot('sidebar.right.pane.tab').some(entry => entry.component === ExecutionGraphTab)).toBe(false)
      expect(f.ctx.slots.entriesOfSlot('main').some(entry => entry.component === GraphPanel)).toBe(false)
      expect(f.ctx.slots.entries('conversation.input.left').some(entry => entry.component === GraphSelectionChip)).toBe(false)
      expect(f.ctx.slots.entries('conversation.composer.dock').some(entry => entry.component === HotInjectDock)).toBe(false)
      expect(f.ctx.slots.entries('conversation.session.header.utilities').some(entry => entry.component === GraphButton)).toBe(false)
      expect(f.ctx.slots.entries('conversation.session.header.utilities').some(entry => entry.component === ExecutionGraphButton)).toBe(false)
      expect(f.ctx.slots.entriesOfSlot('sidebar.panellist').some(entry => entry.component === GraphIcon)).toBe(false)
      expect(f.events).toEqual([
        `mount:${graphRemote.package}`,
        'register:tab-type',
        'register:tab-type',
        'dispose:tab-type',
        'dispose:tab-type',
        `dispose:${graphRemote.package}`,
      ])
    } finally {
      await f.ctx.fiber.dispose()
    }
  })

  it('unwinds the mounted remote when UI registration throws', async () => {
    const f = await createFixture({ failLocaleBind: true })
    try {
      const fiber = f.ctx.plugin(graphUi)
      await fiber
      await vi.waitFor(() => {
        expect(f.events).toEqual([
          `mount:${graphRemote.package}`,
          `dispose:${graphRemote.package}`,
        ])
      })
    } finally {
      await f.ctx.fiber.dispose()
    }
  })

  it('supervises roots without a surface and opens the graph only for the foreground Session', async () => {
    const f = await createFixture()
    const active = SessionId('plugin-write-active'), background = SessionId('plugin-write-background')
    const child = SessionId('plugin-write-child'), fork = SessionId('plugin-write-root-fork')
    const row = (id: SessionId) => ({ id, retainedBy: { mainView: 1 }, running: false })
    f.setSessions([row(active), row(background), { ...row(child), parentId: active, origin: 'subagent' }, { ...row(fork), parentId: active }])
    f.focus(active)
    const first = graphWrite('maps/first.graph.json', '实时写入', 'a')
    const second = graphWrite('maps/second.graph.json', '后台写入', 'b')
    f.remoteCalls.readGraph.mockImplementation(async id => ({ ok: true, value: id === active
      ? { ...first.event, text: first.text } : { ...second.event, text: second.text } }))
    try {
      const fiber = f.ctx.plugin(graphUi)
      await fiber
      await vi.waitFor(() => { expect(f.streams.get(active)).toHaveLength(1); expect(f.streams.get(background)).toHaveLength(1) })
      expect(f.streams.has(child)).toBe(false)
      expect(f.streams.get(fork)).toHaveLength(1)
      f.streams.get(active)?.[0]?.push(first.event)
      f.streams.get(background)?.[0]?.push(second.event)
      await vi.waitFor(() => {
        expect(getGraphSessionStore(active).getState().nodes[0]?.data.label).toBe('实时写入')
        expect(getGraphSessionStore(background).getState().nodes[0]?.data.label).toBe('后台写入')
        expect(f.openTab).toHaveBeenCalledExactlyOnceWith('avenlo-graph')
      })
      f.setSessions([row(active)])
      expect(f.streams.get(background)?.[0]?.signal.aborted).toBe(true)
      await fiber.dispose()
      expect(f.streams.get(active)?.[0]?.signal.aborted).toBe(true)
    } finally { await f.ctx.fiber.dispose(); resetGraphSessionStores() }
  })

  it('keeps unsaved unbound edits and exposes the first AI file as an actionable candidate', async () => {
    const f = await createFixture()
    const id = SessionId('plugin-write-dirty')
    const store = getGraphSessionStore(id, '未命名图')
    store.setNodes([{ id: 'draft', type: 'graph', data: { label: '本地草稿' }, position: { x: 15, y: 16 } }], { markDirty: true })
    f.setSessions([{ id, retainedBy: { mainView: 1 }, running: true }]); f.focus(id)
    const incoming = graphWrite('maps/generated.graph.json', 'AI 文件', 'a')
    f.remoteCalls.readGraph.mockResolvedValue({ ok: true, value: { ...incoming.event, text: incoming.text } })
    try {
      const fiber = f.ctx.plugin(graphUi)
      await fiber
      await vi.waitFor(() => { expect(f.streams.get(id)).toHaveLength(1) })
      f.streams.get(id)?.[0]?.push(incoming.event)
      await vi.waitFor(() => { expect(store.getState().externalWorkspaceFilePath).toBe(incoming.event.filePath) })
      expect(store.getState().lastWriteSha256).toBeUndefined()
      expect(store.getState().nodes.map(node => node.id)).toEqual(['draft'])
      expect(f.openTab).toHaveBeenCalledExactlyOnceWith('avenlo-graph')
      store.acceptExternalVersion()
      expect(store.getState().nodes.map(node => node.id)).toEqual(['model'])
      store.undo()
      expect(store.getState().nodes.map(node => node.id)).toEqual(['draft'])
      await fiber.dispose()
    } finally { await f.ctx.fiber.dispose(); resetGraphSessionStores() }
  })

  it('retries a cold or disconnected stream, fences replay, and never reveals a late background read', async () => {
    vi.useFakeTimers()
    const f = await createFixture()
    const id = SessionId('plugin-write-retry'), next = SessionId('plugin-write-next')
    const row = (id: SessionId) => ({ id, retainedBy: { mainView: 1 }, running: false })
    f.setSessions([row(id), row(next)]); f.focus(id)
    f.remoteCalls.watchWrites.mockImplementationOnce(() => { throw new Error('cold Session') })
    const first = graphWrite('maps/retry.graph.json', '重连后读取', 'a')
    const second = graphWrite(first.event.filePath, '切换后的异步结果', 'b', 2)
    const third = graphWrite(first.event.filePath, '竞态中不匹配的 SHA', 'c', 3)
    const late = Promise.withResolvers<Awaited<ReturnType<GraphSelectionRemote['readGraph']>>>()
    f.remoteCalls.readGraph
      .mockResolvedValueOnce({ ok: true, value: { ...first.event, text: first.text } })
      .mockImplementationOnce(() => late.promise)
      .mockResolvedValueOnce({ ok: true, value: { ...third.event, sha256: 'd'.repeat(64), text: third.text } })
    try {
      const fiber = f.ctx.plugin(graphUi)
      await fiber; await vi.advanceTimersByTimeAsync(250)
      const nextCanvas = getGraphSessionStore(next).getState().nodes
      f.streams.get(id)?.[0]?.push(first.event)
      await vi.advanceTimersByTimeAsync(0)
      expect(f.openTab).toHaveBeenCalledOnce()
      expect(getGraphSessionStore(id).getState().lastWriteSha256).toBe(first.event.sha256)
      f.streams.get(id)?.[0]?.close()
      await vi.advanceTimersByTimeAsync(500)
      expect(f.streams.get(id)).toHaveLength(2)
      f.streams.get(id)?.[1]?.push(first.event)
      f.streams.get(id)?.[1]?.push(second.event)
      await vi.advanceTimersByTimeAsync(0)
      expect(f.remoteCalls.readGraph).toHaveBeenCalledTimes(2)
      f.focus(next)
      late.resolve({ ok: true, value: { ...second.event, text: second.text } })
      f.streams.get(id)?.[1]?.push(third.event)
      await vi.advanceTimersByTimeAsync(0)
      expect(getGraphSessionStore(id).getState().nodes[0]?.data.label).toBe('切换后的异步结果')
      expect(getGraphSessionStore(next).getState().nodes).toBe(nextCanvas)
      expect(f.openTab).toHaveBeenCalledOnce()
      await fiber.dispose()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(f.streams.get(id)).toHaveLength(2)
    } finally {
      late.resolve({ ok: true, value: { ...second.event, text: second.text } })
      await f.ctx.fiber.dispose()
      resetGraphSessionStores()
      vi.useRealTimers()
    }
  })

  it('reopens cold write and selection subscriptions immediately when the root starts running', async () => {
    vi.useFakeTimers()
    const f = await createFixture()
    const id = SessionId('plugin-cold-running')
    const row = (running: boolean) => ({ id, retainedBy: { mainView: 1 }, running })
    f.setSessions([row(false)])
    f.focus(id)
    f.remoteCalls.watchWrites.mockImplementationOnce(() => { throw new Error('cold Session') })
    f.remoteCalls.watch.mockImplementationOnce(() => { throw new Error('cold Session') })
    try {
      const fiber = f.ctx.plugin(graphUi)
      await fiber
      await vi.advanceTimersByTimeAsync(1)
      expect(f.remoteCalls.watch).toHaveBeenCalledTimes(1)
      expect(f.remoteCalls.watchWrites).toHaveBeenCalledTimes(1)
      f.setSessions([row(true)])
      await vi.advanceTimersByTimeAsync(0)
      expect(f.remoteCalls.watch).toHaveBeenCalledTimes(2)
      expect(f.remoteCalls.watchWrites).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(249)
      expect(f.remoteCalls.watch).toHaveBeenCalledTimes(2)
      expect(f.remoteCalls.watchWrites).toHaveBeenCalledTimes(2)
      await fiber.dispose()
    } finally {
      await f.ctx.fiber.dispose()
      resetGraphSessionStores()
      vi.useRealTimers()
    }
  })

  it('opens the right-sidebar graph tab and stores pending distill context on avenlo-explain:distill-graph window event', async () => {
    const win = new EventTarget()
    vi.stubGlobal('window', win)
    resetPendingDistillContexts()
    const f = await createFixture()
    try {
      const fiber = f.ctx.plugin(graphUi)
      await fiber
      await vi.waitFor(() => { expect(f.registerTabType).toHaveBeenCalledTimes(2) })
      win.dispatchEvent(new CustomEvent('avenlo-explain:distill-graph', {
        detail: { sessionId: 'sess-distill-1', title: '状态转移实验', state: 'step=2, lr=0.1' },
      }))
      expect(f.openTab).toHaveBeenCalledWith('avenlo-graph')
      expect(getPendingDistillContext('sess-distill-1')).toMatchObject({
        sessionId: 'sess-distill-1',
        title: '状态转移实验',
        state: 'step=2, lr=0.1',
      })
      await fiber.dispose()
    } finally {
      vi.unstubAllGlobals()
      await f.ctx.fiber.dispose()
      resetPendingDistillContexts()
      resetGraphSessionStores()
    }
  })

  it('resolves remote.avenloPractice via Cordis sub-service lookup in protectPractice even when omitted from Object.entries(ctx.remote)', async () => {
    const f = await createFixture()
    const protect = vi.fn(async () => ({ ok: true, value: { protected: true } }))
    class PracticeNamespace extends Service {
      readonly protect = protect
      constructor(owner: Context) {
        super(owner, 'remote.avenloPractice')
      }
    }
    const practiceFiber = f.ctx.plugin({
      name: 'remote.avenloPractice',
      apply(subCtx) {
        new PracticeNamespace(subCtx)
      },
    })
    await practiceFiber
    try {
      expect(Object.entries(f.ctx.remote).some(([key]) => key === 'avenloPractice')).toBe(false)
      const fiber = f.ctx.plugin(graphUi)
      await fiber
      await vi.waitFor(() => { expect(f.registerTabType).toHaveBeenCalledTimes(2) })

      const tabEntry = f.ctx.slots.entriesOfSlot('sidebar.right.pane.tab')
        .find(entry => entry.component === GraphTab)
      expect(tabEntry).toBeDefined()
      const tabInjected: unknown = Reflect.apply(tabEntry!.inject!, undefined, [])
      assertSelectionInjected(tabInjected)

      const res = await tabInjected.selection.protectPractice?.('sess-p1', ['src/core/**'], ['tests/**'])
      expect(protect).toHaveBeenCalledWith('sess-p1', ['src/core/**'], ['tests/**'], expect.any(AbortSignal))
      expect(res).toEqual({ ok: true, value: { protected: true } })

      await practiceFiber.dispose()
      const afterDispose = await tabInjected.selection.protectPractice?.('sess-p1', ['src/core/**'], ['tests/**'])
      expect(afterDispose).toEqual({
        ok: false,
        error: {
          code: 'PRACTICE_UNAVAILABLE',
          message: 'Practice protection service is unavailable',
        },
      })
      expect(protect).toHaveBeenCalledTimes(1)

      await fiber.dispose()
    } finally {
      await f.ctx.fiber.dispose()
      resetGraphSessionStores()
    }
  })
})
