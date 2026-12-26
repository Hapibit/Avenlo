import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { apply as applyPetPlugin } from '../src/index.ts'
import { deriveDesktopPulseWorkPosture } from '../src/runtime-helpers.ts'
import { closeAllPetCoreDbs } from '../src/core-db-client.ts'
import { PetUiRemote } from '../src/remote.ts'
import { PetStore } from '../src/store.ts'
import { TodoStore } from '../src/todo-store.ts'
import type { ProactivePulseView } from '../src/proactive-engine.ts'

function ownerRemoteFor(ctx: Context): PetUiRemote {
  const principal: Principal = { kind: 'owner' }
  const sig = new AbortController().signal
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloPet', method: 'getDailyBriefing', args: {} },
    service: 'avenloPetUi',
    peer: { id: brandString<PeerId>('briefing-pet-peer'), ctx, principal, interactions: 'none', signal: sig, dispose: async () => {} },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  }
  return ctx.extend({ invocation }).avenloPetUi
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  closeAllPetCoreDbs()
})

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-pet-briefing-'))
  cleanups.push(async () => {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-pet-briefing-')) throw new Error('unexpected dir')
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

describe('avenlo-pet daily briefing and L0 desktop pulse co-working posture', () => {
  it('aggregates and deduplicates open todos, companion promises, and memory promises in getDailyBriefing', async () => {
    const dir = await createTempDir()
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })

    const now = Date.now()
    const nowDate = new Date(now)
    const today = `${String(nowDate.getFullYear()).padStart(4, '0')}-${String(nowDate.getMonth() + 1).padStart(2, '0')}-${String(nowDate.getDate()).padStart(2, '0')}`
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const todos = new TodoStore(dbPath)
    cleanups.push(async () => { todos.dispose() })
    const sig = new AbortController().signal
    const openTodo = await todos.create({ text: '提交周报并同步进度', dueAt: now + 30 * 60_000 }, sig)
    const doneTodo = await todos.create({ text: '已完成的旧待办', dueAt: now - 10_000 }, sig)
    await todos.update(doneTodo.id, { done: true }, doneTodo.updatedAt, sig)

    ctx.provide('avenloCompanion' as never, {
      ambientNow: () => ({
        duePromises: [
          { id: 'p-dup', text: '提交周报并同步进度', targetDate: today },
          { id: 'p-unique', text: '晚上一起复盘算法笔记', targetDate: today },
        ],
      }),
    } as never)
    ctx.provide('avenloMemoryDigest' as never, {
      getPetDigest: () => [
        { id: 'm-promise-1', kind: 'promise', summary: '周末整理家庭相册', text: '周末整理家庭相册' },
        { id: 'm-habit-1', kind: 'habit', summary: '平时喝无糖乌龙茶', text: '平时喝无糖乌龙茶' },
      ],
    } as never)

    const store = await PetStore.open(dbPath)
    cleanups.push(() => store.close())
    const lifetime = new AbortController()
    cleanups.push(async () => { lifetime.abort() })
    new PetUiRemote(ctx, store, lifetime.signal, todos)

    const remote = ownerRemoteFor(ctx)
    const items = await remote.getDailyBriefing({ maxItems: 6 }, sig)

    expect(items).toHaveLength(3)
    expect(items.find(item => item.source === 'pet-todo')).toMatchObject({
      text: '提交周报并同步进度',
      rawId: openTodo.id,
      updatedAt: openTodo.updatedAt,
      triggerCue: 'due-soon',
    })
    expect(items.find(item => item.source === 'companion-promise')).toMatchObject({
      text: '晚上一起复盘算法笔记',
      rawId: 'p-unique',
    })
    expect(items.find(item => item.source === 'memory-promise')).toMatchObject({
      text: '周末整理家庭相册',
      rawId: 'm-promise-1',
    })
    expect(items.some(item => item.text.includes('已完成'))).toBe(false)
    expect(items.some(item => item.text.includes('乌龙茶'))).toBe(false)
  })

  it('reads all pending promises with raw dueAt from companion lifeOverview instead of truncated ambientNow', async () => {
    const dir = await createTempDir()
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })

    const now = Date.now()
    const sig = new AbortController().signal
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const todos = new TodoStore(dbPath)
    cleanups.push(async () => { todos.dispose() })

    ctx.provide('avenloCompanion' as never, {
      lifeOverview: () => ({
        promises: [
          { id: 'lp-1', text: '约定一：检查发布清单', status: 'pending', dueAt: now - 60_000 },
          { id: 'lp-2', text: '约定二：整理错题复盘', status: 'pending', dueAt: now + 30 * 60_000 },
          { id: 'lp-3', text: '约定三：周五代码评审', status: 'pending', dueAt: now + 48 * 60 * 60_000 },
          { id: 'lp-4', text: '已完成旧约定', status: 'done', dueAt: now - 120_000 },
        ],
      }),
      ambientNow: () => ({
        duePromises: [{ id: 'trunc-only', text: '被截断视图条目' }],
      }),
    } as never)

    const store = await PetStore.open(dbPath)
    cleanups.push(() => store.close())
    const lifetime = new AbortController()
    cleanups.push(async () => { lifetime.abort() })
    new PetUiRemote(ctx, store, lifetime.signal, todos)

    const items = await ownerRemoteFor(ctx).getDailyBriefing({ maxItems: 6 }, sig)
    expect(items.map(item => item.rawId)).toEqual(['lp-1', 'lp-2', 'lp-3'])
    expect(items[0]).toMatchObject({ rawId: 'lp-1', triggerCue: 'overdue', dueAt: now - 60_000 })
    expect(items[1]).toMatchObject({ rawId: 'lp-2', triggerCue: 'due-soon', dueAt: now + 30 * 60_000 })
    expect(items[2]).toMatchObject({ rawId: 'lp-3', triggerCue: 'idle-gentle', dueAt: now + 48 * 60 * 60_000 })
  })

  it('maps L0 desktop rhythm pulse categories cleanly in deriveDesktopPulseWorkPosture', () => {
    expect(deriveDesktopPulseWorkPosture({ enabled: true, paused: false, category: 'coding', idleMs: 1000 }))
      .toEqual({ state: 'working', task: '陪你写代码' })
    expect(deriveDesktopPulseWorkPosture({ enabled: true, paused: false, category: 'terminal', idleMs: 1000 }))
      .toEqual({ state: 'working', task: '陪你敲终端' })
    expect(deriveDesktopPulseWorkPosture({ enabled: true, paused: false, category: 'docs', idleMs: 1000 }))
      .toEqual({ state: 'working', task: '陪你看文档' })
    expect(deriveDesktopPulseWorkPosture({ enabled: true, paused: false, category: 'video', idleMs: 1000 }))
      .toEqual({ state: 'thinking', task: '陪你看视频' })
    expect(deriveDesktopPulseWorkPosture({ enabled: true, paused: false, category: 'idle', idleMs: 1000 })).toBeNull()
    expect(deriveDesktopPulseWorkPosture({ enabled: true, paused: false, category: 'blind', idleMs: 1000 })).toBeNull()
    expect(deriveDesktopPulseWorkPosture({ enabled: true, paused: true, category: 'coding', idleMs: 1000 })).toBeNull()
    expect(deriveDesktopPulseWorkPosture({ enabled: false, paused: false, category: 'coding', idleMs: 1000 })).toBeNull()
    expect(deriveDesktopPulseWorkPosture({ enabled: true, paused: false, category: 'coding', idleMs: 200_000 })).toBeNull()
  })

  it('smoothly syncs pet co-working posture on avenloDesktopPulse when idle and yields to busy sessions or panic silence', async () => {
    const dir = await createTempDir()
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    cleanups.push(async () => {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
    })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    const rootAgent = await loop.create(SessionId('pulse-co-work-root'), { provider: 'mock', model: 'mock' })

    ctx.provide('pluginState' as never, {
      register: () => ({
        write: () => {},
        clear: () => {},
        read: () => undefined,
      }),
    } as never)

    const pulseListeners = new Set<(snap: ProactivePulseView) => void>()
    let currentPulse: ProactivePulseView = {
      enabled: true,
      category: 'idle',
      paused: false,
      idleMs: 0,
      continuousCategoryMs: 0,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: Date.now(),
    }
    const emitPulse = (patch: Partial<ProactivePulseView>): void => {
      currentPulse = { ...currentPulse, ...patch, sampledAt: Date.now() }
      for (const listener of pulseListeners) listener(currentPulse)
    }
    ctx.provide('avenloDesktopPulse' as never, {
      isEnabled: () => currentPulse.enabled,
      current: () => currentPulse,
      subscribe: (listener: (snap: ProactivePulseView) => void) => {
        pulseListeners.add(listener)
        return () => { pulseListeners.delete(listener) }
      },
    } as never)

    await ctx.plugin({ name: 'test-pet', inject: ['pluginState', 'agents', 'tools'], apply: applyPetPlugin })
    await vi.waitFor(() => { expect(pulseListeners.size).toBe(1) })

    const watchAbort = new AbortController()
    cleanups.push(async () => { watchAbort.abort() })
    const remote = ownerRemoteFor(ctx)
    const workStates: { state: string; task: string | null }[] = []
    const watchTask = (async () => {
      try {
        for await (const frame of remote.watch(watchAbort.signal)) {
          workStates.push({ state: frame.work.state, task: frame.work.task })
        }
      } catch (_watchAborted) {
        // Expected when test cleanup aborts watchAbort; watchTask settles cleanly without leaking unhandled rejections.
      }
    })()
    cleanups.push(async () => { watchAbort.abort(); await watchTask })
    await vi.waitFor(() => { expect(workStates.length).toBeGreaterThanOrEqual(1) })

    const latestWork = () => workStates.at(-1)

    emitPulse({ category: 'coding', idleMs: 1_000 })
    await vi.waitFor(() => {
      expect(latestWork()).toEqual({ state: 'working', task: '陪你写代码' })
    })

    emitPulse({ category: 'video', idleMs: 2_000 })
    await vi.waitFor(() => {
      expect(latestWork()).toEqual({ state: 'thinking', task: '陪你看视频' })
    })

    // Panic silence clears desktop pulse co-working posture immediately.
    ctx.emit('avenlo/panic-silent', true)
    await vi.waitFor(() => {
      expect(latestWork()).toEqual({ state: 'idle', task: null })
    })
    ctx.emit('avenlo/panic-silent', false)
    await vi.waitFor(() => {
      expect(latestWork()).toEqual({ state: 'thinking', task: '陪你看视频' })
    })

    // Real session work event clears virtual desktop pulse posture immediately.
    rootAgent.session.append('turn/start', { turn: 1 })
    await vi.waitFor(() => {
      expect(latestWork()).toEqual({ state: 'thinking', task: null })
    })

    // Idle pulse clears virtual posture cleanly once session settles.
    rootAgent.session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'legacy' } } })
    emitPulse({ category: 'idle', idleMs: 0 })
    await vi.waitFor(() => {
      expect(latestWork()).toEqual({ state: 'idle', task: null })
    })
  })
})
