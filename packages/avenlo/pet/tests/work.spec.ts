import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import * as petPlugin from '../src/index.ts'
import { PetStore } from '../src/store.ts'
import type { PetId } from '../src/types.ts'
import {
  arbitrateWork,
  arbitrateWorkSessions,
  petWorkTransition,
  taskFromTodo,
  workTaskFromEvent,
  WORK_TERMINAL_KEEP_MS,
  type PetWorkEntry,
} from '../src/work.ts'

const tempDirs: string[] = []
const previousHome = process.env.DSH_HOME

afterEach(async () => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  for (const dir of tempDirs.splice(0)) {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-pet-work-')) {
      throw new Error('unexpected work test directory')
    }
    await rm(dir, { recursive: true, force: true })
  }
})

class IdleAdapter extends LlmAdapter {
  override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

it('maps official Session events to the six task states', () => {
  expect(petWorkTransition({ type: 'turn/start' })).toBe('thinking')
  expect(petWorkTransition({ type: 'tool/call', data: { name: 'bash' } })).toBe('working')
  expect(petWorkTransition({ type: 'tool/call', data: { name: 'ask_user_question' } })).toBe('waiting')
  expect(petWorkTransition({ type: 'tool/result' })).toBe('result')
  expect(petWorkTransition({ type: 'approval/asked' })).toBe('waiting')
  expect(petWorkTransition({ type: 'turn/end', data: { reason: { kind: 'completed' } } })).toBe('success')
  expect(petWorkTransition({ type: 'turn/end', data: { reason: { kind: 'error' } } })).toBe('error')
  expect(petWorkTransition({ type: 'turn/end', data: { reason: { kind: 'aborted' } } })).toBeNull()
  expect(petWorkTransition({ type: 'todo/write' })).toBeUndefined()
})

it('arbitrates waiting above working and the most recent peer first', () => {
  const now = 1000
  const entries = new Map<string, PetWorkEntry>([
    ['a', { state: 'working', task: null, updatedAt: now - 10 }],
    ['b', { state: 'waiting', task: '选择方案', updatedAt: now - 20 }],
    ['c', { state: 'working', task: '读取文件', updatedAt: now - 5 }],
  ])
  expect(arbitrateWork(entries, now)).toEqual({ state: 'waiting', task: '选择方案' })
})

it('lets terminal states expire and falls back to idle', () => {
  const now = 1000
  const entries = new Map<string, PetWorkEntry>([
    ['a', { state: 'success', task: null, updatedAt: now - WORK_TERMINAL_KEEP_MS - 1 }],
    ['b', { state: 'success', task: null, updatedAt: now - 1 }],
  ])
  expect(arbitrateWork(entries, now)).toEqual({ state: 'success', task: null })
  entries.delete('b')
  expect(arbitrateWork(entries, now)).toEqual({ state: 'idle', task: null })
})

it('extracts the last in-progress todo and truncates by code point and UTF-16 length', () => {
  expect(taskFromTodo({ data: { todos: [
    { status: 'pending', content: '待办' },
    { status: 'in_progress', content: '第一步' },
    { status: 'in_progress', content: '第二步' },
  ] } })).toBe('第二步')
  const long = '汉'.repeat(50)
  const clampedLong = taskFromTodo({ data: { todos: [{ status: 'in_progress', content: long }] } })
  expect(clampedLong).toBe('汉'.repeat(39) + '…')
  expect(Array.from(clampedLong ?? '')).toHaveLength(40)
  expect((clampedLong ?? '').length).toBeLessThanOrEqual(40)

  const astral = '😀'.repeat(25)
  const clampedAstral = taskFromTodo({ data: { todos: [{ status: 'in_progress', content: `\x00${astral}\n\t` }] } }) ?? ''
  expect(clampedAstral.endsWith('…')).toBe(true)
  expect(clampedAstral.length).toBeLessThanOrEqual(40)
  expect(Array.from(clampedAstral).length).toBeLessThanOrEqual(40)
  expect(clampedAstral).toBe('😀'.repeat(19) + '…')

  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'pwsh' } })).toBe('执行命令')
  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'view_file' } })).toBe('查看文件')
  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'avenlo_explain_widget' } })).toBe('生成讲解组件')
  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'avenlo_graph_write' } })).toBe('绘制思维图')
  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'avenlo_graph_read_material' } })).toBe('阅读图参考')
  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'avenlo_kb_sync' } })).toBe('同步知识库')
  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'avenlo_companion_todo' } })).toBe('管理个人待办')
  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'avenlo_observe_screen' } })).toBe('观察屏幕')
  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'avenlo_pet_action' } })).toBe('播放桌宠动作')
  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'avenlo_pet_play' } })).toBe('avenlo_pet_play')
  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'avenlo_pet_state' } })).toBe('avenlo_pet_state')
  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'read_image' } })).toBe('查看图片')
  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'str_replace_editor' } })).toBe('修改代码')
  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'present' } })).toBe('展示交付物')
  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'subagent_fork' } })).toBe('分叉子任务')
  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'job_output' } })).toBe('查看后台输出')
  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'create_goal' } })).toBe('创建目标')
  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'mcp__github__create_issue' } })).toBe('调用外部工具')

  const controlEvent = workTaskFromEvent({ type: 'tool/call', data: { name: `\x07${'x'.repeat(50)}\n` } }) ?? ''
  expect(controlEvent).toBe('x'.repeat(39) + '…')
  expect(controlEvent.length).toBe(40)
  expect(taskFromTodo({ data: { todos: [] } })).toBeNull()
})

it('clears per-session work entries via PetStore.clearWork and notifies only when an entry existed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-pet-work-'))
  tempDirs.push(dir)
  const store = await PetStore.open(join(dir, 'pet.json'))
  try {
    const legacy = brandString<PetId>('avenlo-pet')
    let notifications = 0
    const off = store.subscribePet(legacy, () => { notifications += 1 })

    expect(store.clearWork('missing-session')).toBe(false)
    expect(notifications).toBe(0)

    store.setWork('session-waiting', 'waiting', '确认部署')
    store.setWork('session-working', 'working', '运行检查')
    expect(store.view().work).toEqual({ state: 'waiting', task: '确认部署' })
    const beforeClear = notifications

    expect(store.clearWork('session-waiting')).toBe(true)
    expect(notifications).toBe(beforeClear + 1)
    expect(store.view().work).toEqual({ state: 'working', task: '运行检查' })

    expect(store.clearWork('session-waiting')).toBe(false)
    expect(notifications).toBe(beforeClear + 1)

    expect(store.clearWork('session-working')).toBe(true)
    expect(store.view().work).toEqual({ state: 'idle', task: null })
    off()
  } finally {
    await store.close()
  }
  expect(store.clearWork('after-close')).toBe(false)
})

it('clears stale session work state when agent/disposed fires in the pet plugin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-pet-work-'))
  tempDirs.push(dir)
  process.env.DSH_HOME = dir

  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    ctx.llm.registerAdapter(['mock'], new IdleAdapter())
    await mountAgentLoopTestHarness(ctx)
    const sidA = SessionId('work-dispose-a')
    const sidB = SessionId('work-dispose-b')
    const handleA = await ctx.agents.create({ sessionId: sidA, agentOptions: { provider: 'mock', model: 'mock' } })
    const handleB = await ctx.agents.create({ sessionId: sidB, agentOptions: { provider: 'mock', model: 'mock' } })

    await ctx.plugin(petPlugin)

    const readWork = async () => {
      const controller = new AbortController()
      const principal: Principal = { kind: 'owner' }
      const invocation: RemoteInvocation = {
        request: { namespace: 'avenloPet', method: 'watch', args: {} },
        service: 'avenloPetUi',
        peer: {
          id: brandString<PeerId>('work-dispose-peer'),
          ctx,
          principal,
          interactions: 'none',
          signal: controller.signal,
          dispose: async () => {},
        },
        signal: controller.signal,
        uplink: <In>(): AsyncIterable<In> => ({
          [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
        }),
      }
      const stream = ctx.extend({ invocation }).avenloPetUi.watch(controller.signal)
      const iterator = stream[Symbol.asyncIterator]()
      try {
        const first = await iterator.next()
        if (first.done) throw new Error('expected initial PetView')
        return first.value.work
      } finally {
        controller.abort()
        await iterator.return?.()
      }
    }

    ctx.emit('session/event', handleA.agent.session, { type: 'approval/asked', seq: SessionSeq(0), time: Date.now() } as never)
    ctx.emit('session/event', handleB.agent.session, { type: 'tool/call', seq: SessionSeq(0), time: Date.now(), data: { name: 'bash' } } as never)
    expect(await readWork()).toMatchObject({ state: 'waiting' })

    await handleA.dispose()
    expect(await readWork()).toMatchObject({ state: 'working' })

    await handleB.dispose()
    expect(await readWork()).toEqual({ state: 'idle', task: null })
  } finally {
    await ctx.fiber.dispose()
  }
})

it('collects multiple concurrent active session work entries for desktop subtitle display and maps tool tasks', () => {
  const now = 2000
  const entries = new Map<string, PetWorkEntry>([
    ['s1', { state: 'working', title: '重构登录', task: '编辑文件', updatedAt: now - 5 }],
    ['s2', { state: 'waiting', title: '发布审核', task: '确认部署', updatedAt: now - 20 }],
    ['s3', { state: 'thinking', title: '撰写日报', task: null, updatedAt: now - 2 }],
    ['s4', { state: 'success', title: '已超时', task: null, updatedAt: now - WORK_TERMINAL_KEEP_MS - 10 }],
    ['s5', { state: 'error', title: '单测失败', task: null, updatedAt: now - 15 }],
  ])
  const sessions = arbitrateWorkSessions(entries, now)
  expect(sessions.map(item => item.sessionId)).toEqual(['s2', 's5', 's1', 's3'])
  expect(sessions[0]?.title).toBe('发布审核')
  expect(workTaskFromEvent({ type: 'tool/call', data: { name: 'edit_file' } })).toBe('编辑文件')
  expect(workTaskFromEvent({ type: 'turn/start' })).toBeUndefined()
})

it('expires terminal work entries via timer and preserves todo task over tool/call within the same turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-pet-work-'))
  tempDirs.push(dir)
  const store = await PetStore.open(join(dir, 'pet.json'))
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    const legacy = brandString<PetId>('avenlo-pet')
    let notifications = 0
    const off = store.subscribePet(legacy, () => { notifications += 1 })

    // Turn 1: thinking -> todo/write -> tool/call -> turn/end (completed)
    store.setWork('s1', 'thinking')
    expect(store.view().work).toEqual({ state: 'thinking', task: null })

    store.setWorkTask('s1', '实现核心逻辑')
    expect(store.view().work).toEqual({ state: 'thinking', task: '实现核心逻辑' })

    store.setWork('s1', 'working', '执行命令')
    expect(store.view().work).toEqual({ state: 'working', task: '实现核心逻辑' })

    store.setWork('s1', 'success', undefined)
    expect(store.view().work).toEqual({ state: 'success', task: '实现核心逻辑' })

    const beforeExpiry = notifications
    await vi.advanceTimersByTimeAsync(WORK_TERMINAL_KEEP_MS + 5)
    expect(notifications).toBeGreaterThan(beforeExpiry)
    expect(store.view().work).toEqual({ state: 'idle', task: null })

    // Turn 2: todo task clears on turn/start (thinking) and tool/call label works again
    store.setWork('s1', 'working', '旧工具')
    store.setWorkTask('s1', '旧待办')
    store.setWork('s1', 'thinking')
    expect(store.view().work).toEqual({ state: 'thinking', task: null })
    store.setWork('s1', 'working', '读取文件')
    expect(store.view().work).toEqual({ state: 'working', task: '读取文件' })

    off()
  } finally {
    vi.useRealTimers()
    await store.close()
  }
})
