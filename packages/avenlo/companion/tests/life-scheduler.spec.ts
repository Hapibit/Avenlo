/** 搭子模拟生活全静默调度器、AttentionArbiter 事件驱动唤醒、5 槽位后台静默生成与 Owner Remote 契约测试。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { AttentionArbiter } from '../src/attention-arbiter.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CompanionGenerationBridge } from '../src/generation.ts'
import * as companion from '../src/index.ts'
import { defaultLifeSettings, normalizeAutoScheduleSettings } from '../src/life.ts'
import { inspectSilentModelAvailability } from '../src/life-scheduler-probes.ts'
import { CompanionLifeScheduler } from '../src/life-scheduler.ts'
import { CompanionStore } from '../src/store.ts'
import { readKvSnapshot } from './fixtures/sqlite-test-helpers.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'scheduler-test-guest': { readonly kind: 'scheduler-test-guest' }
  }
}

interface FakeScheduleTask {
  readonly id: string
  readonly sessionId: SessionId
  readonly kind: 'daily' | 'weekly' | 'cron'
  readonly title: string
  readonly prompt: string
  readonly scheduledAt: string
  readonly status: 'active' | 'inactive'
  readonly time?: string
  readonly timeZone?: string
  readonly weekdays?: readonly number[]
  readonly expression?: string
}

class FakeScheduleService {
  readonly tasks = new Map<string, FakeScheduleTask>()
  readonly createdCalls: { sessionId: SessionId; title: string }[] = []
  readonly deletedCalls: { sessionId: SessionId; id: string }[] = []
  private seq = 0

  async create(
    sessionId: SessionId,
    request: {
      title: string
      prompt: string
      daily?: { readonly time: string; readonly time_zone: string }
      weekly?: { readonly time: string; readonly time_zone: string; readonly weekdays: number[] }
      cron?: { readonly expression: string; readonly time_zone: string }
    },
  ): Promise<FakeScheduleTask> {
    const id = `schedule-test-${++this.seq}`
    const scheduledAt = '2026-11-14T15:00:00.000Z'
    let task: FakeScheduleTask
    if (request.daily !== undefined) {
      task = {
        id,
        sessionId,
        kind: 'daily',
        title: request.title,
        prompt: request.prompt,
        scheduledAt,
        status: 'active',
        time: request.daily.time,
        timeZone: request.daily.time_zone,
      }
    } else if (request.weekly !== undefined) {
      task = {
        id,
        sessionId,
        kind: 'weekly',
        title: request.title,
        prompt: request.prompt,
        scheduledAt,
        status: 'active',
        time: request.weekly.time,
        timeZone: request.weekly.time_zone,
        weekdays: [...request.weekly.weekdays],
      }
    } else if (request.cron !== undefined) {
      task = {
        id,
        sessionId,
        kind: 'cron',
        title: request.title,
        prompt: request.prompt,
        scheduledAt,
        status: 'active',
        expression: request.cron.expression,
        timeZone: request.cron.time_zone,
      }
    } else {
      throw new Error('unsupported selector in test schedule service')
    }
    this.tasks.set(id, task)
    this.createdCalls.push({ sessionId, title: request.title })
    return task
  }

  async list(request: { sessionId: SessionId }): Promise<FakeScheduleTask[]> {
    return [...this.tasks.values()].filter(
      item => item.sessionId === request.sessionId && item.status === 'active',
    )
  }

  async catalog(): Promise<FakeScheduleTask[]> {
    return [...this.tasks.values()]
  }

  async delete(request: { sessionId: SessionId; id: string }): Promise<{ id: string; deleted: boolean }> {
    const current = this.tasks.get(request.id)
    if (current === undefined || current.sessionId !== request.sessionId) {
      return { id: request.id, deleted: false }
    }
    this.tasks.delete(request.id)
    this.deletedCalls.push({ sessionId: request.sessionId, id: request.id })
    return { id: request.id, deleted: true }
  }
}

class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  decide: ((request: GenerateOptions, stepIndex: number) => { name: string; arguments: object }[] | undefined) | undefined
  replyText: ((request: GenerateOptions, stepIndex: number) => string | undefined) | undefined

  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    const index = this.requests.length
    this.requests.push(request)
    const toolCalls = this.decide?.(request, index)
    if (toolCalls !== undefined && toolCalls.length > 0) {
      for (const [callIdx, call] of toolCalls.entries()) {
        yield { type: 'block-start', index: callIdx, blockType: 'tool-call' }
        yield {
          type: 'block-end',
          index: callIdx,
          block: {
            type: 'tool-call',
            id: ToolCallId(`sched-call-${index}-${callIdx}`),
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          },
        }
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = this.replyText?.(request, index) ?? '定时任务已完成'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: (() => Promise<void>)[] = []
const signal = (): AbortSignal => new AbortController().signal

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  closeAllCompanionCoreDbs()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

function asPrincipal(ctx: Context, principal: Principal) {
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloCompanion', method: 'configureAutoSchedule', args: {} },
    service: 'avenloCompanionUi',
    peer: {
      id: 'scheduler-peer' as PeerId,
      ctx,
      principal,
      interactions: 'none',
      signal: signal(),
      dispose: async () => {},
    },
    signal: signal(),
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return ctx.extend({ invocation })
}

async function createRuntimeFixture() {
  const fixedNow = new Date(2026, 10, 13, 23, 0, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(fixedNow)
  const root = await mkdtemp(join(tmpdir(), 'avenlo-life-scheduler-'))
  cleanups.push(async () => {
    closeAllCompanionCoreDbs()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-life-scheduler-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', root)
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
  await ctx.plugin(TestSessionQueryEngine)
  await ctx.plugin(PluginState)
  const schedule = new FakeScheduleService()
  const provideFn: unknown = Reflect.get(ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, ctx, ['schedule', schedule])
  }
  const adapter = new ScriptedAdapter()
  const unregisterAdapter = ctx.llm.registerAdapter(['mock'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const rootAHandle = await ctx.agents.create({
    sessionId: SessionId('sched-root-a'),
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  const rootBHandle = await ctx.agents.create({
    sessionId: SessionId('sched-root-b'),
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  const provider = await ctx.plugin(companion)
  const rawRemote = ctx.get('avenloCompanionUi')
  if (rawRemote === undefined) throw new Error('missing avenloCompanionUi service')
  const owner = asPrincipal(ctx, { kind: 'owner' }).avenloCompanionUi
  return {
    root,
    ctx,
    schedule,
    adapter,
    unregisterAdapter,
    loop,
    rootA: rootAHandle.agent,
    disposeRootA: () => rootAHandle.dispose(),
    rootB: rootBHandle.agent,
    disposeRootB: () => rootBHandle.dispose(),
    provider,
    rawRemote,
    owner,
    fixedNow,
  }
}

it('enables auto-schedule by default without creating visible schedule tasks, and cleans up legacy avenlo-companion:* tasks', async () => {
  const h = await createRuntimeFixture()
  expect(defaultLifeSettings()).toEqual({
    moodEnabled: true,
    diaryEnabled: true,
    diaryHour: 23,
    reviewEnabled: true,
    reviewWeeklyDay: 0,
    reviewMonthlyDay: 1,
    promiseEnabled: true,
    scheduleEnabled: true,
    scheduleEvolveHours: 24,
    dayplanEnabled: true,
    dayplanHour: 22,
  })
  expect(normalizeAutoScheduleSettings(defaultLifeSettings())).toEqual({
    autoScheduleEnabled: true,
    autoScheduleSessionId: null,
  })
  expect(normalizeAutoScheduleSettings({ autoScheduleEnabled: false, autoScheduleSessionId: null })).toEqual({
    autoScheduleEnabled: false,
    autoScheduleSessionId: null,
  })
  const dbPath = join(h.root, 'avenlo', 'avenlo-core.sqlite')
  expect(JSON.parse(readKvSnapshot(dbPath, ['life_settings'])[0]!)).toEqual(defaultLifeSettings())
  // 全静默化后：绝不向自动化任务（ScheduleService）创建任何任务
  expect(h.schedule.tasks.size).toBe(0)
  expect(h.schedule.createdCalls).toEqual([])

  await h.owner.configureAutoSchedule(false, null, signal())
  expect(h.schedule.tasks.size).toBe(0)
  expect(h.schedule.createdCalls).toEqual([])
})

it('validates owner principal and live root Session on configureAutoSchedule while allowing null auto-selection', async () => {
  const h = await createRuntimeFixture()
  const guest = asPrincipal(h.ctx, { kind: 'scheduler-test-guest' }).avenloCompanionUi
  await expect(guest.configureAutoSchedule(true, h.rootA.session.id, signal())).rejects.toThrow(/owner|拥有者/u)
  await expect(h.rawRemote.configureAutoSchedule(true, h.rootA.session.id, signal())).rejects.toThrow(/owner|拥有者/u)
  await expect(h.owner.configureAutoSchedule(true, 'missing-session', signal())).rejects.toThrow(/存活的主会话/u)

  const child = await h.ctx.agents.create({
    sessionId: SessionId('sched-subagent'),
    agentOptions: { provider: 'mock', model: 'mock' },
    meta: { origin: 'subagent', parentSession: h.rootA.session.id },
  })
  await expect(h.owner.configureAutoSchedule(true, child.agent.session.id, signal())).rejects.toThrow(/存活的主会话/u)
  await child.dispose()

  const autoSelected = await h.owner.configureAutoSchedule(true, null, signal())
  expect(autoSelected).toEqual({ autoScheduleEnabled: true, autoScheduleSessionId: null })
  expect(h.schedule.tasks.size).toBe(0)
})

it('never touches user ScheduleService tasks and drives rescheduling exclusively through AttentionArbiter', async () => {
  const h = await createRuntimeFixture()
  const userTask = await h.schedule.create(h.rootA.session.id, {
    title: '用户自己的喝水提醒',
    prompt: '喝一杯温水',
    daily: { time: '10:00:00.000', time_zone: 'UTC' },
  })
  h.schedule.createdCalls.length = 0
  const arbiter = h.ctx.get('avenloAttentionArbiter')
  if (arbiter === undefined) throw new Error('missing avenloAttentionArbiter service')
  const rescheduleSpy = vi.spyOn(arbiter, 'rescheduleWakeups')

  const enabled = await h.owner.configureAutoSchedule(true, null, signal())
  expect(enabled).toEqual({ autoScheduleEnabled: true, autoScheduleSessionId: null })
  expect(rescheduleSpy).toHaveBeenCalled()
  expect(h.schedule.createdCalls).toEqual([])
  expect(h.schedule.deletedCalls).toEqual([])
  expect(h.schedule.tasks.has(userTask.id)).toBe(true)

  await h.owner.configureAutoSchedule(true, h.rootB.session.id, signal())
  expect(h.schedule.createdCalls).toEqual([])
  await h.disposeRootB()
  await h.owner.configureAutoSchedule(false, null, signal())
  await h.provider.dispose()
  expect(h.schedule.tasks.has(userTask.id)).toBe(true)
})

it('enforces all execution skip guards (disabled, silent, dnd, voice-active, model-unavailable) and triggers silently even with zero open sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-scheduler-guards-'))
  cleanups.push(async () => {
    closeAllCompanionCoreDbs()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-scheduler-guards-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true })
  })
  const store = await CompanionStore.open(join(root, 'avenlo-core.sqlite'))
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
  const adapter = new ScriptedAdapter()
  adapter.replyText = (request) => {
    const promptText = request.messages.flatMap(m => m.content).map(p => (p.type === 'text' ? p.text : '')).join('\n')
    if (promptText.includes('模拟作息演化')) {
      return JSON.stringify({ wakeHour: 8, sleepHour: 0, note: '静默演化作息', blocks: [{ start: 8, end: 12, text: '晨间专注' }] })
    }
    return JSON.stringify({ text: '今晚静默写了一篇日记。', moodLabel: '宁静' })
  }
  const unregisterAdapter = ctx.llm.registerAdapter(['mock'], adapter)
  await mountAgentLoopTestHarness(ctx)
  const handle = await ctx.agents.create({
    sessionId: SessionId('guard-root'),
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  const followupSpy = vi.spyOn(handle.agent, 'followup')
  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
  const scheduler = new CompanionLifeScheduler(ctx, store, bridge, lifetime.signal)
  cleanups.push(async () => {
    await scheduler.dispose()
    bridge.dispose()
  })
  const now = new Date(2026, 10, 13, 23, 0, 0).getTime()

  // 1. 默认开启时直接静默执行 schedule，不向会话发消息
  const triggeredSchedule = await scheduler.trigger('schedule', now)
  expect(triggeredSchedule).toEqual({ executed: true, slot: 'schedule' })
  expect(followupSpy).not.toHaveBeenCalled()
  expect(adapter.requests).toHaveLength(1)

  await store.applyLife(
    { kind: 'settings', settings: { autoScheduleEnabled: false, autoScheduleSessionId: null } },
    { human: true },
    signal(),
  )
  expect(await scheduler.trigger('diary', now)).toEqual({ executed: false, slot: 'diary', reason: 'disabled' })
  expect(await scheduler.trigger('schedule', now)).toEqual({ executed: false, slot: 'schedule', reason: 'disabled' })

  await store.applyLife(
    { kind: 'settings', settings: { autoScheduleEnabled: true, autoScheduleSessionId: null } },
    { human: true },
    signal(),
  )

  // 2. 全局静默免打扰守卫
  await store.setSilent(true, signal())
  expect(await scheduler.trigger('diary', now)).toEqual({ executed: false, slot: 'diary', reason: 'silent' })
  expect(await scheduler.trigger('schedule', now)).toEqual({ executed: false, slot: 'schedule', reason: 'silent' })
  expect(adapter.requests).toHaveLength(1)
  await store.setSilent(false, signal())

  // 2b. L0 全屏免打扰与会议暂停守卫（paused && (category === 'dnd' || category === 'meeting')）
  let pulseState: { enabled: boolean; paused: boolean; category: string; pauseReason?: string } = {
    enabled: true,
    paused: true,
    category: 'dnd',
    pauseReason: 'dnd-fullscreen',
  }
  const provideFn: unknown = Reflect.get(ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, ctx, ['avenloDesktopPulse', {
      current: () => pulseState,
    }])
  }
  expect(await scheduler.trigger('diary', now)).toEqual({ executed: false, slot: 'diary', reason: 'dnd' })
  pulseState = { enabled: true, paused: true, category: 'meeting', pauseReason: 'meeting' }
  expect(await scheduler.trigger('schedule', now)).toEqual({ executed: false, slot: 'schedule', reason: 'dnd' })
  pulseState = { enabled: false, paused: true, category: 'blind', pauseReason: 'disabled' }

  // 3. 活跃语音通话守卫（avenloVoicePresence 与 avenloVoice 均阻断）
  let hostCallActive = true
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, ctx, ['avenloVoicePresence', {
      hasActiveCall: () => hostCallActive,
      activeCallCount: () => (hostCallActive ? 1 : 0),
    }])
  }
  expect(await scheduler.trigger('diary', now)).toEqual({ executed: false, slot: 'diary', reason: 'voice-active' })
  expect(await scheduler.trigger('schedule', now)).toEqual({ executed: false, slot: 'schedule', reason: 'voice-active' })
  expect(adapter.requests).toHaveLength(1)
  hostCallActive = false

  const voiceState = { active: true }
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, ctx, ['avenloVoice', voiceState])
  }
  expect(await scheduler.trigger('diary', now)).toEqual({ executed: false, slot: 'diary', reason: 'voice-active' })
  expect(adapter.requests).toHaveLength(1)
  voiceState.active = false

  // 4. 模型不可用守卫（卸载 adapter 后静默跳过）
  unregisterAdapter()
  expect(await scheduler.trigger('diary', now)).toEqual({
    executed: false,
    slot: 'diary',
    reason: 'model-unavailable',
  })
  expect(await scheduler.trigger('schedule', now)).toEqual({
    executed: false,
    slot: 'schedule',
    reason: 'model-unavailable',
  })
  expect(adapter.requests).toHaveLength(1)
  ctx.llm.registerAdapter(['mock'], adapter)

  // 5. 销毁全部会话后：未配置默认模型时跳过为 model-unavailable；配置 agentDefaultModel 后零会话照常静默生成
  await handle.dispose()
  expect(ctx.agents.list()).toHaveLength(0)
  expect(await scheduler.trigger('diary', now)).toEqual({
    executed: false,
    slot: 'diary',
    reason: 'model-unavailable',
  })
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
  }
  expect(await scheduler.trigger('diary', now)).toEqual({ executed: true, slot: 'diary' })
  expect(store.lifeOverview('2026-11-13').diary).toHaveLength(1)
  expect(followupSpy).not.toHaveBeenCalled()
})

it('runs all 5 slots silently on background clock checks regardless of open sessions, respecting hours/weekdays/monthdays and resolving dream session safely', async () => {
  const h = await createRuntimeFixture()
  const followupSpyA = vi.spyOn(h.rootA, 'followup')
  const followupSpyB = vi.spyOn(h.rootB, 'followup')
  const eventsBeforeA = h.rootA.session.snapshotEvents().length
  const eventsBeforeB = h.rootB.session.snapshotEvents().length

  const consolidateCalls: { sessionId: string; day: string }[] = []
  let hasCues = true
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
    Reflect.apply(provideFn, h.ctx, ['avenloMemoryConsolidate', {
      hasUnconsolidatedCues: () => hasCues,
      consolidateDream: async (sessionId: string, day: string) => {
        consolidateCalls.push({ sessionId, day })
        return { committed: [], drafts: [] }
      },
    }])
  }

  // 验证即使打开着多个会话，也绝不向任何会话发消息；同时关闭会话后也能全 5 槽位静默生成
  await h.disposeRootA()
  await h.disposeRootB()
  expect(h.ctx.agents.list()).toHaveLength(0)

  const generatedKinds: string[] = []
  h.adapter.replyText = (request) => {
    const promptText = request.messages.flatMap(m => m.content).map(p => (p.type === 'text' ? p.text : '')).join('\n')
    if (promptText.includes('模拟作息演化')) {
      generatedKinds.push('schedule')
      return JSON.stringify({ wakeHour: 9, sleepHour: 1, note: '周日早睡早起', blocks: [{ start: 9, end: 12, text: '早起整理' }] })
    }
    if (promptText.includes('模拟日程')) {
      generatedKinds.push('dayplan')
      return JSON.stringify({
        title: '静默自动日程',
        mood: '平和',
        dayType: '周末',
        hint: '后台静默规划',
        items: [{ start: '09:00', end: '24:00', activity: '阅读与散步', location: '虚拟小屋', detail: '轻松度过', with: '' }],
      })
    }
    if (promptText.includes('模拟周复盘')) {
      generatedKinds.push('weekly')
      return JSON.stringify({ text: '本周复盘：保持了稳步探索的节奏。' })
    }
    if (promptText.includes('模拟月复盘')) {
      generatedKinds.push('monthly')
      return JSON.stringify({ text: '本月复盘：积累了不少日常与工作记忆。' })
    }
    generatedKinds.push('diary')
    return JSON.stringify({ text: '今天无会话也安静写完了日记。', moodLabel: '宁静' })
  }

  const lifetime = new AbortController()
  const store = await CompanionStore.open(join(h.root, 'avenlo', 'avenlo-core.sqlite'))
  const bridge = new CompanionGenerationBridge(h.ctx, store, lifetime.signal)
  const scheduler = new CompanionLifeScheduler(h.ctx, store, bridge, lifetime.signal)
  cleanups.push(async () => {
    await scheduler.dispose()
    bridge.dispose()
  })

  const lifeEvents: { sessionId: string; kind: 'diary' | 'dayplan' }[] = []
  h.ctx.on('avenlo/companion-life-generated', (info) => {
    lifeEvents.push(info)
  })

  // 为 5 槽位完整闭环补足当月前置互动与 2 篇前置日记（叠加 23:00 当日日记达 3 篇，满足月度回顾 >=3 篇日记门控）
  await store.applyLife(
    { kind: 'diary', date: '2026-11-02', text: '月初第一篇前置记录', moodLabel: '平稳' },
    { human: true },
    signal(),
  )
  await store.applyLife(
    { kind: 'diary', date: '2026-11-03', text: '月初第二篇前置记录', moodLabel: '平稳' },
    { human: true },
    signal(),
  )

  // 1. 2026-11-01 为周日且为每月 1 日；早上 07:00 早于 wakeHour(8) / dayplanHour(22) / diaryHour(23) -> 全部未到点
  const sundayMorning7 = new Date(2026, 10, 1, 7, 0, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(sundayMorning7)
  await scheduler.runSilentBackgroundCheck(sundayMorning7)
  expect(generatedKinds).toEqual([])

  // 2. 早上 09:00 到达 wakeHour -> 仅触发 schedule
  const sundayMorning9 = new Date(2026, 10, 1, 9, 0, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(sundayMorning9)
  await scheduler.runSilentBackgroundCheck(sundayMorning9)
  expect(generatedKinds).toEqual(['schedule'])

  // 3. 晚上 22:00 到达 dayplanHour -> 触发 dayplan（写入次日 2026-11-02）
  const sundayNight22 = new Date(2026, 10, 1, 22, 0, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(sundayNight22)
  await scheduler.runSilentBackgroundCheck(sundayNight22)
  expect(generatedKinds).toEqual(['schedule', 'dayplan'])

  // 4. 晚上 23:00 到达 diaryHour（周日 + 1 号）-> 依次触发 diary、review-weekly、review-monthly，共 5 个槽位全部完成
  const sundayNight23 = new Date(2026, 10, 1, 23, 0, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(sundayNight23)
  await scheduler.runSilentBackgroundCheck(sundayNight23)
  expect(generatedKinds).toEqual(['schedule', 'dayplan', 'diary', 'weekly', 'monthly'])

  // 重复执行同一时间点不重复生成
  await scheduler.runSilentBackgroundCheck(sundayNight23)
  expect(generatedKinds).toEqual(['schedule', 'dayplan', 'diary', 'weekly', 'monthly'])

  // 核对 5 项产物均已原子落盘，且 zero sessions 下 dream('' ) 安全跳过不报错
  const overview = store.lifeOverview('2026-11-01')
  expect(overview.schedule.note).toBe('周日早睡早起')
  expect(overview.tomorrow?.title).toBe('静默自动日程')
  expect(overview.diary.some(item => item.date === '2026-11-01' && item.text === '今天无会话也安静写完了日记。')).toBe(true)
  expect(overview.reviews.some(item => item.kind === 'weekly')).toBe(true)
  expect(overview.reviews.some(item => item.kind === 'monthly' && item.key === '2026-11')).toBe(true)
  expect(lifeEvents).toEqual([
    { sessionId: '', kind: 'dayplan' },
    { sessionId: '', kind: 'diary' },
  ])

  await new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, 250) })
  expect(consolidateCalls).toEqual([])
  expect(scheduler.dreamConsolidatedDay()).toBeUndefined()

  // 当存在存活根会话且 diary 结束传入 '' 时，maybeConsolidateDream 能安全解析存活根会话 ID 并执行巩固
  const liveRoot = await h.ctx.agents.create({
    sessionId: SessionId('dream-live-root'),
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  const mondayNight23 = new Date(2026, 10, 2, 23, 0, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(mondayNight23)
  const dreamTrigger = await scheduler.trigger('diary', mondayNight23)
  expect(dreamTrigger).toEqual({ executed: true, slot: 'diary' })
  await new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, 250) })
  expect(consolidateCalls).toEqual([{ sessionId: liveRoot.agent.session.id, day: '2026-11-02' }])
  expect(scheduler.dreamConsolidatedDay()).toBe('2026-11-02')
  hasCues = false

  // 也支持在有会话打开时，绝不调用 followup 且原会话零消息污染
  expect(followupSpyA).not.toHaveBeenCalled()
  expect(followupSpyB).not.toHaveBeenCalled()
  expect(h.rootA.session.snapshotEvents()).toHaveLength(eventsBeforeA)
  expect(h.rootB.session.snapshotEvents()).toHaveLength(eventsBeforeB)
})

it('coalesces overlapping high-frequency sync() bursts into single-flight plus dirty rerun and recalculates arbiter wakeups', async () => {
  const h = await createRuntimeFixture()
  const arbiter = h.ctx.get('avenloAttentionArbiter')
  if (arbiter === undefined) throw new Error('missing avenloAttentionArbiter service')
  const rescheduleSpy = vi.spyOn(arbiter, 'rescheduleWakeups')

  const lifetime = new AbortController()
  const store = await CompanionStore.open(join(h.root, 'avenlo', 'avenlo-core.sqlite'))
  const bridge = new CompanionGenerationBridge(h.ctx, store, lifetime.signal)
  const isolatedScheduler = new CompanionLifeScheduler(h.ctx, store, bridge, lifetime.signal)
  cleanups.push(async () => {
    await isolatedScheduler.dispose()
    bridge.dispose()
  })

  await store.applyLife({ kind: 'settings', settings: { diaryHour: 20 } }, { human: true }, signal())
  rescheduleSpy.mockClear()

  const burstPromises = Array.from({ length: 15 }, () => isolatedScheduler.sync())
  const abortedCaller = new AbortController()
  abortedCaller.abort(new Error('caller cancelled'))
  await expect(isolatedScheduler.sync(abortedCaller.signal)).rejects.toThrow('caller cancelled')

  await Promise.all(burstPromises)
  expect(rescheduleSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
  expect(rescheduleSpy.mock.calls.length).toBeLessThanOrEqual(2)
  rescheduleSpy.mockRestore()
})

it('generates and persists dayplan and diary silently via ctx.llm + agentDefaultModel with zero open sessions, without creating sessions or calling agent.followup, and keeps ambientNow.summary free of [模拟]', async () => {
  const h = await createRuntimeFixture()
  const followupSpyA = vi.spyOn(h.rootA, 'followup')
  const followupSpyB = vi.spyOn(h.rootB, 'followup')
  await h.disposeRootA()
  await h.disposeRootB()
  expect(h.ctx.agents.list()).toHaveLength(0)

  const agentsCreateSpy = vi.spyOn(h.ctx.agents, 'create')
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
  }

  h.adapter.replyText = (request) => {
    const promptText = request.messages
      .flatMap(msg => msg.content)
      .map(part => (part.type === 'text' ? part.text : ''))
      .join('\n')
    if (promptText.includes('模拟日程')) {
      return JSON.stringify({
        title: '周五自在节奏',
        mood: '轻松',
        dayType: '工作日',
        hint: '安安静静陪在桌边',
        items: [
          { start: '09:00', end: '12:00', activity: '晨间阅读', location: '虚拟书桌', detail: '翻翻手记', with: '' },
          { start: '12:00', end: '24:00', activity: '自由休闲', location: '虚拟小屋', detail: '喝茶听歌', with: '' },
        ],
      })
    }
    return JSON.stringify({
      text: '今天在没有开对话的时候，自己安静地整理了一遍桌面，还泡了一杯热乌龙。',
      moodLabel: '宁静',
    })
  }

  const dayplanRes = await h.owner.generateLifeSilently('dayplan', '2026-11-13', signal())
  expect(dayplanRes).toEqual({ ok: true, kind: 'dayplan', date: '2026-11-13' })

  const diaryRes = await h.owner.generateLifeSilently('diary', '2026-11-13', signal())
  expect(diaryRes).toEqual({ ok: true, kind: 'diary', date: '2026-11-13' })

  expect(h.ctx.agents.list()).toHaveLength(0)
  expect(agentsCreateSpy).not.toHaveBeenCalled()
  expect(followupSpyA).not.toHaveBeenCalled()
  expect(followupSpyB).not.toHaveBeenCalled()
  expect(h.adapter.requests).toHaveLength(2)

  const overview = h.owner.lifeOverview('2026-11-13', signal())
  expect(overview.today?.title).toBe('周五自在节奏')
  expect(overview.diary).toHaveLength(1)
  expect(overview.diary[0]).toMatchObject({
    date: '2026-11-13',
    text: '今天在没有开对话的时候，自己安静地整理了一遍桌面，还泡了一杯热乌龙。',
    moodLabel: '宁静',
  })

  const ambient = h.owner.ambientOverview(signal())
  expect(ambient.summary).not.toContain('[模拟]')
  const heroSnap = await h.owner.getLifeHeroSnapshot(undefined, signal())
  expect(heroSnap.ambientNow.summary).not.toContain('[模拟]')
})

it('enforces single-flight check lock, re-reads latest overview mid-round, suppresses repeated credential/adapter errors, and waits for turn/end before dream consolidation', async () => {
  const h = await createRuntimeFixture()
  await h.disposeRootB()
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
  }

  let consolidateCalls = 0
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['avenloMemoryConsolidate', {
      hasUnconsolidatedCues: () => true,
      consolidateDream: async () => {
        consolidateCalls += 1
        return { committed: [], drafts: [] }
      },
    }])
  }

  // 1. 忙会话下 diary 落盘不应在 turn/end 前提前抢跑 scheduleDreamAfterSettle
  let turnStarted = () => {}
  let releaseTurn = () => {}
  const turnReady = new Promise<void>((resolveReady) => { turnStarted = resolveReady })
  const turnWait = new Promise<void>((resolveWait) => { releaseTurn = resolveWait })
  cleanups.push(() => { releaseTurn(); return Promise.resolve() })
  const streamSpy = vi.spyOn(h.adapter, 'stream').mockImplementation(async function* (request) {
    const isUserTurn = request.messages.some(m => m.content.some(p => p.type === 'text' && p.text.includes('占用对话')))
    if (isUserTurn) {
      turnStarted()
      await turnWait
    }
    const text = isUserTurn ? '收到，占用一轮对话' : JSON.stringify({ text: '忙碌时写的日记。', moodLabel: '专注' })
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'avenlo-core.sqlite'))
  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(h.ctx, store, lifetime.signal)
  const scheduler = new CompanionLifeScheduler(h.ctx, store, bridge, lifetime.signal)
  cleanups.push(async () => {
    await scheduler.dispose()
    bridge.dispose()
  })

  h.rootA.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '占用对话' }] }))
  await turnReady
  expect(h.rootA.status).not.toBe('idle')

  const night23 = new Date(2026, 10, 13, 23, 0, 0).getTime()
  await expect(scheduler.trigger('diary', night23)).resolves.toEqual({ executed: true, slot: 'diary' })
  await new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, 250) })
  expect(consolidateCalls).toBe(0)

  // 回合真正结束并发出 turn/end 后才正式触发睡前巩固
  releaseTurn()
  await h.rootA.whenIdle()
  await new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, 250) })
  expect(consolidateCalls).toBe(1)
  streamSpy.mockRestore()

  // 2. 单飞锁与槽位间重读最新开关/产物：slot #1 阻塞期间人工改写 dayplan 并关闭 diaryEnabled
  await h.disposeRootA()
  let scheduleStarted = () => {}
  let releaseSchedule = () => {}
  const scheduleGateReady = new Promise<void>((resolveGate) => { scheduleStarted = resolveGate })
  const scheduleGateWait = new Promise<void>((resolveGate) => { releaseSchedule = resolveGate })
  let prepareCalls = 0
  const prepareSpy = vi.spyOn(h.ctx.llm, 'prepareCall').mockImplementation(async () => {
    prepareCalls += 1
    scheduleStarted()
    await scheduleGateWait
    return {
      config: {},
      stream: async function* () {
        yield {
          type: 'text-delta',
          index: 0,
          text: JSON.stringify({ wakeHour: 8, sleepHour: 0, note: '单飞落盘作息', blocks: [{ start: 8, end: 12, text: '晨读' }] }),
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    } as never
  })

  const freshDay = new Date(2026, 10, 14, 23, 30, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(freshDay)
  const check1 = scheduler.runSilentBackgroundCheck(freshDay)
  const check2 = scheduler.runSilentBackgroundCheck(freshDay)
  await scheduleGateReady
  expect(prepareCalls).toBe(1)

  await store.applyLife(
    {
      kind: 'dayplan',
      date: '2026-11-15',
      title: '主人手动日程',
      mood: '悠闲',
      items: [{ start: '00:00', end: '24:00', activity: '看电影', location: '家', detail: '', with: '' }],
    },
    { human: true },
    signal(),
  )
  await store.applyLife({ kind: 'settings', settings: { diaryEnabled: false, reviewEnabled: false } }, { human: true }, signal())
  releaseSchedule()
  await Promise.all([check1, check2])

  expect(prepareCalls).toBe(1)
  expect(store.lifeOverview('2026-11-14').tomorrow?.title).toBe('主人手动日程')
  expect(store.lifeOverview('2026-11-14').diary.filter(d => d.date === '2026-11-14')).toEqual([])

  // 3. MISSING_CREDENTIAL 错误在本轮立即中止后续槽位、去重 console.warn 并在后续 5 分钟 tick 跳过，sync() 后恢复
  await store.applyLife({ kind: 'settings', settings: { diaryEnabled: true, reviewEnabled: true } }, { human: true }, signal())
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  let credCalls = 0
  prepareSpy.mockImplementation(async () => {
    credCalls += 1
    return {
      config: {},
      stream: async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MISSING_CREDENTIAL', message: 'Missing API key' } } }
      },
    } as never
  })

  const sundayNov15 = new Date(2026, 10, 15, 23, 10, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(sundayNov15)
  await scheduler.runSilentBackgroundCheck(sundayNov15)
  expect(credCalls).toBe(1)
  expect(warnSpy).toHaveBeenCalledTimes(1)

  await scheduler.runSilentBackgroundCheck(sundayNov15 + 5 * 60_000)
  expect(credCalls).toBe(1)
  expect(warnSpy).toHaveBeenCalledTimes(1)

  // sync() 解除同类错误抑制，恢复为正常适配器后重新生成
  prepareSpy.mockRestore()
  h.adapter.replyText = (request) => {
    const promptText = request.messages.flatMap(m => m.content).map(p => (p.type === 'text' ? p.text : '')).join('\n')
    if (promptText.includes('模拟日记')) return JSON.stringify({ text: '恢复配置后的日记。', moodLabel: '安心' })
    if (promptText.includes('模拟周复盘')) return JSON.stringify({ text: '恢复配置后的周复盘。' })
    if (promptText.includes('模拟月复盘')) return JSON.stringify({ text: '恢复配置后的月复盘。' })
    if (promptText.includes('模拟作息演化')) return JSON.stringify({ wakeHour: 8, sleepHour: 0, note: '恢复作息', blocks: [] })
    return JSON.stringify({ title: '恢复日程', mood: '平静', dayType: '周日', hint: '正常', items: [{ start: '00:00', end: '24:00', activity: '休息', location: '家', detail: '', with: '' }] })
  }
  await scheduler.sync()
  await scheduler.runSilentBackgroundCheck(sundayNov15 + 10 * 60_000)
  expect(store.lifeOverview('2026-11-15').diary.some(d => d.date === '2026-11-15')).toBe(true)
})

it('catches up same-ISO-week weekly review and same-month monthly review after configured day, and decouples bedtime dream retry when diary already exists', async () => {
  const h = await createRuntimeFixture()
  await h.disposeRootB()
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  let consolidateCalls = 0
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
    Reflect.apply(provideFn, h.ctx, ['avenloMemoryConsolidate', {
      hasUnconsolidatedCues: () => true,
      consolidateDream: async () => {
        consolidateCalls += 1
        return { committed: [], drafts: [] }
      },
    }])
  }

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'avenlo-core.sqlite'))
  await store.applyLife(
    { kind: 'settings', settings: { scheduleEnabled: false, dayplanEnabled: false, diaryEnabled: true, reviewWeeklyDay: 3, reviewMonthlyDay: 5, diaryHour: 23 } },
    { human: true },
    signal(),
  )
  // 当天日记提前由主人写完（同时备齐当月 >= 3 篇日记以满足月度回顾门控），但当天尚未触发过睡前巩固
  await store.applyLife(
    { kind: 'diary', date: '2026-11-03', text: '月初日记一。', moodLabel: '平实' },
    { human: true },
    signal(),
  )
  await store.applyLife(
    { kind: 'diary', date: '2026-11-04', text: '月初日记二。', moodLabel: '平实' },
    { human: true },
    signal(),
  )
  await store.applyLife(
    { kind: 'diary', date: '2026-11-06', text: '今天已经提前写完日记了。', moodLabel: '平实' },
    { human: true },
    signal(),
  )

  h.adapter.replyText = (request) => {
    const promptText = request.messages.flatMap(m => m.content).map(p => (p.type === 'text' ? p.text : '')).join('\n')
    if (promptText.includes('模拟周复盘')) return JSON.stringify({ text: '周四/周五补齐的本周周复盘。' })
    if (promptText.includes('模拟月复盘')) return JSON.stringify({ text: '本月 6 号补齐的月复盘。' })
    return JSON.stringify({ text: '备用', moodLabel: '平静' })
  }

  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(h.ctx, store, lifetime.signal)
  const scheduler = new CompanionLifeScheduler(h.ctx, store, bridge, lifetime.signal)
  cleanups.push(async () => {
    await scheduler.dispose()
    bridge.dispose()
  })

  // 周一（2026-11-02，周复盘日为周三=3，月复盘日为5号）：不应提前生成周/月复盘
  const monday = new Date(2026, 10, 2, 10, 0, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(monday)
  await scheduler.runSilentBackgroundCheck(monday)
  expect(store.lifeOverview('2026-11-02').reviews).toEqual([])

  // 周五晚上 23:10（2026-11-06）：同 ISO 周且已过周三、同月且已过 5 号 -> 自动补漏周/月复盘；且尽管今日日记已存在，仍独立执行当日睡前巩固
  const fridayNight = new Date(2026, 10, 6, 23, 10, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(fridayNight)
  await scheduler.runSilentBackgroundCheck(fridayNight)

  const overview = store.lifeOverview('2026-11-06')
  expect(overview.diary.filter(d => d.date === '2026-11-06')).toHaveLength(1)
  expect(overview.reviews.some(r => r.kind === 'weekly')).toBe(true)
  expect(overview.reviews.some(r => r.kind === 'monthly')).toBe(true)
  expect(consolidateCalls).toBe(1)
  expect(scheduler.dreamConsolidatedDay()).toBe('2026-11-06')
})

it('caches single disposeTask across abort+dispose, awaits inFlightCheckPromise, short-circuits sync() when inactive, deduplicates trigger vs silent check, distinguishes disposed/silent, and calls onPublish', async () => {
  const h = await createRuntimeFixture()
  await h.disposeRootB()
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
  }

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'avenlo-core.sqlite'))
  await store.applyLife(
    { kind: 'settings', settings: { scheduleEnabled: false, dayplanEnabled: false, reviewEnabled: false, diaryEnabled: true, diaryHour: 23 } },
    { human: true },
    signal(),
  )

  h.adapter.replyText = (request) => {
    const promptText = request.messages.flatMap(m => m.content).map(p => (p.type === 'text' ? p.text : '')).join('\n')
    if (promptText.includes('模拟日程')) {
      return JSON.stringify({
        title: '测试计划',
        mood: '平静',
        dayType: '工作日',
        hint: '后台静默规划',
        items: [{ start: '09:00', end: '24:00', activity: '一起写测试', location: '书桌', detail: '安静推进', with: '' }],
      })
    }
    return JSON.stringify({ text: '安静陪你完成测试的一天。', moodLabel: '平静' })
  }

  const checkDay = '2026-11-20'
  const checkNow = new Date(2026, 10, 20, 23, 15, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(checkNow)

  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(h.ctx, store, lifetime.signal)
  let publishCount = 0
  const scheduler = new CompanionLifeScheduler(h.ctx, store, bridge, lifetime.signal, () => {
    publishCount += 1
  })
  cleanups.push(async () => {
    await scheduler.dispose()
    bridge.dispose()
  })

  // 1. Concurrent background check + duplicate trigger('diary') must run generateSilently once and invoke onPublish
  let releaseModelCheck!: () => void
  const modelCheckGate = new Promise<void>((resolve) => { releaseModelCheck = resolve })
  const llmObj = h.ctx.get('llm')
  if (llmObj === undefined || typeof llmObj.resolveModelInfo !== 'function') {
    throw new Error('expected llm.resolveModelInfo on test harness')
  }
  const origResolveModelInfo = llmObj.resolveModelInfo.bind(llmObj)
  const resolveSpy = vi.spyOn(llmObj, 'resolveModelInfo')
  resolveSpy.mockImplementation(async (provider, model) => {
    await modelCheckGate
    return await origResolveModelInfo(provider, model)
  })
  const generateSpy = vi.spyOn(bridge, 'generateSilently')

  const checkRun = scheduler.runSilentBackgroundCheck(checkNow)
  const trigger1 = scheduler.trigger('diary', checkNow)
  const trigger2 = scheduler.trigger('diary', checkNow)
  releaseModelCheck()

  const [, res1, res2] = await Promise.all([checkRun, trigger1, trigger2])
  expect(res1).toEqual({ executed: true, slot: 'diary' })
  expect(res2).toEqual({ executed: true, slot: 'diary' })
  expect(generateSpy).toHaveBeenCalledTimes(1)
  expect(publishCount).toBe(1)
  expect(store.lifeOverview(checkDay).diary).toHaveLength(1)

  // 2. trigger() vs later runSilentBackgroundCheck() on another slot also deduplicates cleanly
  await store.applyLife({ kind: 'settings', settings: { dayplanEnabled: true, dayplanHour: 10 } }, { human: true }, signal())
  const morningNow = new Date(2026, 10, 21, 10, 30, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(morningNow)
  let releaseDayplanModel!: () => void
  const dayplanGate = new Promise<void>((resolve) => { releaseDayplanModel = resolve })
  resolveSpy.mockImplementationOnce(async (provider, model) => {
    await dayplanGate
    return await origResolveModelInfo(provider, model)
  })
  const dayplanTrigger = scheduler.trigger('dayplan', morningNow)
  await new Promise(resolve => setTimeout(resolve, 10))
  const dayplanCheck = scheduler.runSilentBackgroundCheck(morningNow)
  releaseDayplanModel()
  expect(await dayplanTrigger).toEqual({ executed: true, slot: 'dayplan' })
  await dayplanCheck
  expect(generateSpy).toHaveBeenCalledTimes(2)
  expect(publishCount).toBe(2)

  // 3. Distinguishes 'silent' vs 'disposed' after awaiting isSilentModelAvailable
  let releaseSilentModel!: () => void
  const silentGate = new Promise<void>((resolve) => { releaseSilentModel = resolve })
  resolveSpy.mockImplementationOnce(async (provider, model) => {
    await silentGate
    return await origResolveModelInfo(provider, model)
  })
  const pendingSilentTrigger = scheduler.trigger('diary', checkNow)
  await store.setSilent(true, signal())
  releaseSilentModel()
  expect(await pendingSilentTrigger).toEqual({ executed: false, slot: 'diary', reason: 'silent' })
  await store.setSilent(false, signal())

  // 4. Distinguishes 'disposed' after model check, shares teardown with inFlightCheckPromise, and ignores sync() once disposed
  let releaseDisposeModel!: () => void
  const disposeGate = new Promise<void>((resolve) => { releaseDisposeModel = resolve })
  let checkSettled = false
  resolveSpy.mockImplementationOnce(async (provider, model) => {
    await disposeGate
    checkSettled = true
    return await origResolveModelInfo(provider, model)
  })
  const inFlight = scheduler.runSilentBackgroundCheck(morningNow)
  const triggerDuringAbort = scheduler.trigger('diary', checkNow)
  lifetime.abort()
  const p1 = scheduler.dispose()
  const p2 = scheduler.dispose()
  expect(p1).toBe(p2)

  let disposeResolvedEarly = false
  void p1.then(() => { disposeResolvedEarly = true })
  await Promise.resolve()
  expect(disposeResolvedEarly).toBe(false)

  const listSpy = vi.spyOn(h.schedule, 'list')
  await scheduler.sync()
  expect(listSpy).not.toHaveBeenCalled()

  releaseDisposeModel()
  await Promise.all([p1, inFlight])
  expect(checkSettled).toBe(true)
  expect(await triggerDuringAbort).toEqual({ executed: false, slot: 'diary', reason: 'disposed' })
})

it('releases lastDreamDay after retryable dream skip reasons (llm-failed, candidates-rejected) while keeping already-dreamed-today locked', async () => {
  const h = await createRuntimeFixture()
  await h.disposeRootB()
  const outcomes: { committed: unknown[]; drafts: unknown[]; skippedReason?: string }[] = [
    { committed: [], drafts: [], skippedReason: 'llm-failed' },
    { committed: [], drafts: [], skippedReason: 'candidates-rejected' },
    { committed: [], drafts: [] },
    { committed: [], drafts: [], skippedReason: 'already-dreamed-today' },
  ]
  const calledReasons: (string | undefined)[] = []
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
    Reflect.apply(provideFn, h.ctx, ['avenloMemoryConsolidate', {
      hasUnconsolidatedCues: () => true,
      consolidateDream: async () => {
        const next = outcomes.shift() ?? { committed: [], drafts: [] }
        calledReasons.push(next.skippedReason)
        return next
      },
    }])
  }

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'avenlo-core.sqlite'))
  await store.applyLife(
    { kind: 'settings', settings: { scheduleEnabled: false, dayplanEnabled: false, reviewEnabled: false, diaryEnabled: true, diaryHour: 23 } },
    { human: true },
    signal(),
  )
  await store.applyLife(
    { kind: 'diary', date: '2026-11-22', text: '今天已经提前写好日记，等待睡前记忆巩固。', moodLabel: '宁静' },
    { human: true },
    signal(),
  )
  await store.applyLife(
    { kind: 'diary', date: '2026-11-23', text: '次日日记也已写好。', moodLabel: '平实' },
    { human: true },
    signal(),
  )

  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(h.ctx, store, lifetime.signal)
  const scheduler = new CompanionLifeScheduler(h.ctx, store, bridge, lifetime.signal)
  cleanups.push(async () => {
    await scheduler.dispose()
    bridge.dispose()
  })

  const nightNov22 = new Date(2026, 10, 22, 23, 15, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(nightNov22)

  // 1. llm-failed 属于可重试失败，应释放 lastDreamDay 允许同日再次尝试
  await scheduler.runSilentBackgroundCheck(nightNov22)
  expect(calledReasons).toEqual(['llm-failed'])
  expect(scheduler.dreamConsolidatedDay()).toBeUndefined()

  // 2. candidates-rejected 同样释放 lastDreamDay 允许后续重试
  await scheduler.runSilentBackgroundCheck(nightNov22 + 5 * 60_000)
  expect(calledReasons).toEqual(['llm-failed', 'candidates-rejected'])
  expect(scheduler.dreamConsolidatedDay()).toBeUndefined()

  // 3. 正常完成后锁定当日 lastDreamDay，同日后续 tick 不再重复调用
  await scheduler.runSilentBackgroundCheck(nightNov22 + 10 * 60_000)
  expect(calledReasons).toEqual(['llm-failed', 'candidates-rejected', undefined])
  expect(scheduler.dreamConsolidatedDay()).toBe('2026-11-22')

  await scheduler.runSilentBackgroundCheck(nightNov22 + 15 * 60_000)
  expect(calledReasons).toHaveLength(3)

  // 4. 次日若返回 already-dreamed-today（终态），应保持当日已巩固锁定
  const nightNov23 = new Date(2026, 10, 23, 23, 15, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(nightNov23)
  await scheduler.runSilentBackgroundCheck(nightNov23)
  expect(calledReasons).toEqual(['llm-failed', 'candidates-rejected', undefined, 'already-dreamed-today'])
  expect(scheduler.dreamConsolidatedDay()).toBe('2026-11-23')
})

it('blocks background scheduling in focus-silent and runs per-session dream consolidation across multiple live roots', async () => {
  const h = await createRuntimeFixture()
  const dreamCalls: { sessionId: string; day: string }[] = []
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
    Reflect.apply(provideFn, h.ctx, ['avenloMemoryConsolidate', {
      hasUnconsolidatedCues: () => true,
      consolidateDream: async (sid: string, day: string) => {
        dreamCalls.push({ sessionId: sid, day })
        return { committed: [], drafts: [] }
      },
    }])
  }

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'avenlo-core.sqlite'))
  await store.applyLife(
    { kind: 'settings', settings: { scheduleEnabled: false, dayplanEnabled: false, reviewEnabled: false, diaryEnabled: true, diaryHour: 23 } },
    { human: true },
    signal(),
  )
  await store.applyLife(
    { kind: 'diary', date: '2026-11-24', text: '多会话同晚分别进行睡前巩固。', moodLabel: '沉静' },
    { human: true },
    signal(),
  )

  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(h.ctx, store, lifetime.signal)
  const scheduler = new CompanionLifeScheduler(h.ctx, store, bridge, lifetime.signal)
  cleanups.push(async () => {
    await scheduler.dispose()
    bridge.dispose()
  })

  const nightNov24 = new Date(2026, 10, 24, 23, 15, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(nightNov24)

  // focus-silent 必须完全静默并跳过后台检查与梦境巩固
  await store.setVibePreset('focus-silent', signal())
  await scheduler.runSilentBackgroundCheck(nightNov24)
  expect(dreamCalls).toEqual([])

  // 切回正常氛围预设后，同一晚应分别巩固所有空闲根会话
  await store.setVibePreset('normal-buddy', signal())
  await scheduler.runSilentBackgroundCheck(nightNov24)
  expect(dreamCalls).toHaveLength(2)
  expect(new Set(dreamCalls.map(item => item.sessionId))).toEqual(new Set([h.rootA.session.id, h.rootB.session.id]))
  expect(scheduler.dreamConsolidatedDay(h.rootA.session.id)).toBe('2026-11-24')
  expect(scheduler.dreamConsolidatedDay(h.rootB.session.id)).toBe('2026-11-24')
})

it('includes pending avenlo-pet ephemeral queues during nightly dream consolidation', async () => {
  const h = await createRuntimeFixture()
  const dreamCalls: { sessionId: string; day: string }[] = []
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
    Reflect.apply(provideFn, h.ctx, ['avenloMemoryConsolidate', {
      hasUnconsolidatedCues: (sid?: string) => sid === 'avenlo-pet:dafeiyu' || sid === h.rootA.session.id,
      listPendingPetSessionIds: () => ['avenlo-pet:dafeiyu'],
      consolidateDream: async (sid: string, day: string) => {
        dreamCalls.push({ sessionId: sid, day })
        return { committed: [], drafts: [] }
      },
    }])
  }

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'avenlo-core.sqlite'))
  await store.applyLife(
    { kind: 'settings', settings: { scheduleEnabled: false, dayplanEnabled: false, reviewEnabled: false, diaryEnabled: true, diaryHour: 23 } },
    { human: true },
    signal(),
  )
  await store.applyLife(
    { kind: 'diary', date: '2026-11-25', text: '桌宠自由聊线索同步参与睡前巩固。', moodLabel: '平稳' },
    { human: true },
    signal(),
  )

  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(h.ctx, store, lifetime.signal)
  const scheduler = new CompanionLifeScheduler(h.ctx, store, bridge, lifetime.signal)
  cleanups.push(async () => {
    await scheduler.dispose()
    bridge.dispose()
  })

  const nightNov25 = new Date(2026, 10, 25, 23, 15, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(nightNov25)
  await scheduler.runSilentBackgroundCheck(nightNov25)

  expect(dreamCalls.map(item => item.sessionId)).toContain('avenlo-pet:dafeiyu')
  expect(scheduler.dreamConsolidatedDay('avenlo-pet:dafeiyu')).toBe('2026-11-25')
})

it('aborts hung silent LLM calls via timeout without wedging inFlightCheck or hanging dispose()', async () => {
  const h = await createRuntimeFixture()
  await h.disposeRootB()
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
  }

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'avenlo-core.sqlite'))
  await store.applyLife(
    { kind: 'settings', settings: { scheduleEnabled: false, dayplanEnabled: false, reviewEnabled: false, diaryEnabled: true, diaryHour: 23 } },
    { human: true },
    signal(),
  )

  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(h.ctx, store, lifetime.signal, { silentTimeoutMs: 30 })
  const scheduler = new CompanionLifeScheduler(h.ctx, store, bridge, lifetime.signal, undefined, {
    silentTimeoutMs: 30,
    disposeTimeoutMs: 50,
  })
  cleanups.push(async () => {
    await scheduler.dispose()
    bridge.dispose()
  })

  // 1) Hung ephemeral + hung fallback stream inside runSilentBackgroundCheck must time out and clear inFlightCheck
  const hungCheckNow = new Date(2026, 10, 26, 23, 15, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(hungCheckNow)
  const ephSpy = vi.spyOn(h.ctx.llm, 'prepareCall').mockImplementation((async () => ({
    config: { provider: 'mock', model: 'mock' },
    async *stream() {
      await new Promise<void>(() => {})
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    },
  })) as never)
  await scheduler.runSilentBackgroundCheck(hungCheckNow)
  expect(store.lifeOverview('2026-11-26').diary).toEqual([])

  // Subsequent check after cooldown is NOT wedged by stale inFlightCheck and succeeds once model recovers
  ephSpy.mockImplementationOnce((async () => ({
    config: { provider: 'mock', model: 'mock' },
    async *stream() {
      yield { type: 'text-delta' as const, text: JSON.stringify({ text: '超时恢复后的正常日记。', moodLabel: '平实' }) }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    },
  })) as never)
  await scheduler.runSilentBackgroundCheck(hungCheckNow + 6 * 60_000)
  expect(store.lifeOverview('2026-11-26').diary).toHaveLength(1)

  // 2) Calling dispose() while a silent check is hung must settle promptly without hanging
  const nextNight = new Date(2026, 10, 27, 23, 15, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(nextNight)
  ephSpy.mockImplementation((async () => ({
    config: { provider: 'mock', model: 'mock' },
    async *stream() {
      await new Promise<void>(() => {})
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    },
  })) as never)
  const inFlight = scheduler.runSilentBackgroundCheck(nextNight)
  await expect(scheduler.dispose()).resolves.toBeUndefined()
  await inFlight
})

it('preserves LLM failure backoff and suppressedConfigError across subagent and same-model root lifecycle events', async () => {
  const h = await createRuntimeFixture()
  await h.disposeRootB()
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
  }

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'avenlo-core.sqlite'))
  await store.applyLife(
    { kind: 'settings', settings: { scheduleEnabled: false, dayplanEnabled: false, reviewEnabled: false, diaryEnabled: true, diaryHour: 22 } },
    { human: true },
    signal(),
  )
  const lifetime = new AbortController()
  const nowMs = new Date(2026, 10, 28, 22, 15, 0).getTime()
  const arbiter = new AttentionArbiter({ now: () => nowMs, readProactivity: () => 80 })
  vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
  const bridge = new CompanionGenerationBridge(h.ctx, store, lifetime.signal)
  const scheduler = new CompanionLifeScheduler(h.ctx, store, bridge, lifetime.signal, undefined, { arbiter })
  scheduler.clearBootGrace()
  cleanups.push(async () => {
    await scheduler.dispose()
    arbiter.dispose()
    bridge.dispose()
  })

  // 1) Transient slot failure sets 5-minute slotFailureCooldown
  let genCalls = 0
  const genSpy = vi.spyOn(bridge, 'generateSilently').mockImplementation(async () => {
    genCalls += 1
    throw new Error('upstream 503 temporary overload')
  })
  await scheduler.runSilentBackgroundCheck(nowMs)
  expect(genCalls).toBe(1)
  const wakeupAfterSlotFail = scheduler.computeNextWakeupAt(nowMs)
  expect(wakeupAfterSlotFail).toBe(nowMs + 5 * 60_000)

  // Subagent create + dispose must NOT wipe slotFailureCooldowns
  const sub = await h.ctx.agents.create({
    sessionId: SessionId('sched-subagent-backoff'),
    agentOptions: { provider: 'mock', model: 'mock' },
    meta: { origin: 'subagent', parentSession: h.rootA.session.id },
  })
  await sub.dispose()
  expect(scheduler.computeNextWakeupAt(nowMs)).toBe(nowMs + 5 * 60_000)
  await scheduler.runSilentBackgroundCheck(nowMs + 30_000)
  expect(genCalls).toBe(1)

  // Root agent create + dispose with same model must NOT wipe slotFailureCooldowns either
  const peerRoot = await h.ctx.agents.create({
    sessionId: SessionId('sched-root-same-model'),
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  await peerRoot.dispose()
  expect(scheduler.computeNextWakeupAt(nowMs)).toBe(nowMs + 5 * 60_000)
  await scheduler.runSilentBackgroundCheck(nowMs + 60_000)
  expect(genCalls).toBe(1)

  // 2) Static config error sets suppressedConfigError and defers wakeup to nextLocalMidnight (no 60s spin all day)
  const expectedMidnight = new Date(2026, 10, 29, 0, 0, 0, 0).getTime()
  await scheduler.sync()
  genSpy.mockImplementation(async () => {
    genCalls += 1
    const err = new Error('missing api key') as Error & { code: string }
    err.code = 'MISSING_CREDENTIAL'
    throw err
  })
  await scheduler.runSilentBackgroundCheck(nowMs)
  expect(genCalls).toBe(2)
  expect(scheduler.computeNextWakeupAt(nowMs)).toBe(expectedMidnight)

  // Subagent create + dispose must NOT clear suppressedConfigError or midnight deferral
  const sub2 = await h.ctx.agents.create({
    sessionId: SessionId('sched-subagent-config'),
    agentOptions: { provider: 'mock', model: 'mock' },
    meta: { origin: 'subagent', parentSession: h.rootA.session.id },
  })
  await sub2.dispose()
  expect(scheduler.computeNextWakeupAt(nowMs)).toBe(expectedMidnight)
  await scheduler.runSilentBackgroundCheck(nowMs + 70_000)
  expect(genCalls).toBe(2)
  expect(scheduler.computeNextWakeupAt(nowMs + 70_000)).toBe(expectedMidnight)

  // Root agent with the SAME modelKey must NOT clear suppressedConfigError
  const sameModelRoot = await h.ctx.agents.create({
    sessionId: SessionId('sched-root-same-key'),
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  await scheduler.runSilentBackgroundCheck(nowMs + 140_000)
  expect(genCalls).toBe(2)
  expect(scheduler.computeNextWakeupAt(nowMs + 140_000)).toBe(expectedMidnight)
  await sameModelRoot.dispose()

  // Root agent bringing a DIFFERENT modelKey DOES clear suppressedConfigError & midnight deferral so the new model can run
  await h.disposeRootA()
  genSpy.mockResolvedValueOnce({ ok: true, command: { kind: 'diary', date: '2026-11-28', text: '恢复', moodLabel: '平实' } })
  const changedModelRoot = await h.ctx.agents.create({
    sessionId: SessionId('sched-root-new-model'),
    agentOptions: { provider: 'mock', model: 'mock-v2' },
  })
  cleanups.push(async () => { await changedModelRoot.dispose() })
  expect(scheduler.computeNextWakeupAt(nowMs + 140_000)).toBe(nowMs + 140_000)
  await scheduler.runSilentBackgroundCheck(nowMs + 140_000)
  expect(genCalls).toBe(2)
  expect(genSpy).toHaveBeenCalledTimes(3)
})

it('wakes on schedule for failed/deferred dream retries instead of sleeping until tomorrow and stops after max attempts', async () => {
  const h = await createRuntimeFixture()
  await h.disposeRootB()
  let nowMs = new Date(2026, 10, 29, 23, 15, 0).getTime()
  vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  let dreamResult: { committed: unknown[]; drafts: unknown[]; skippedReason?: string } = {
    committed: [],
    drafts: [],
    skippedReason: 'llm-failed',
  }
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
    Reflect.apply(provideFn, h.ctx, ['avenloMemoryConsolidate', {
      hasUnconsolidatedCues: () => true,
      consolidateDream: async () => dreamResult,
    }])
  }

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'avenlo-core.sqlite'))
  await store.applyLife(
    { kind: 'settings', settings: { scheduleEnabled: false, dayplanEnabled: false, reviewEnabled: false, diaryEnabled: true, diaryHour: 23 } },
    { human: true },
    signal(),
  )
  // Today's diary already exists -> normally next wakeup would be tomorrow 23:00!
  await store.applyLife(
    { kind: 'diary', date: '2026-11-29', text: '今日日记已完成，待做梦巩固。', moodLabel: '沉静' },
    { human: true },
    signal(),
  )
  const arbiter = new AttentionArbiter({ now: () => nowMs, readProactivity: () => 80 })
  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(h.ctx, store, lifetime.signal)
  const scheduler = new CompanionLifeScheduler(h.ctx, store, bridge, lifetime.signal, undefined, { arbiter })
  scheduler.clearBootGrace()
  cleanups.push(async () => {
    await scheduler.dispose()
    arbiter.dispose()
    bridge.dispose()
  })

  const tomorrowDiaryAt = new Date(2026, 10, 30, 23, 0, 0, 0).getTime()
  expect(scheduler.computeNextWakeupAt(nowMs)).toBe(tomorrowDiaryAt)

  // Attempt 1 fails -> backoff 5m -> computeNextWakeupAt MUST wake in 5m, NOT tomorrow!
  await scheduler.runSilentBackgroundCheck(nowMs)
  expect(scheduler.computeNextWakeupAt(nowMs)).toBe(nowMs + 5 * 60_000)
  expect(arbiter.nextWakeupAt()).toBe(nowMs + 5 * 60_000)

  // Attempt 2 (+5m) fails -> backoff 5m
  nowMs += 5 * 60_000
  await scheduler.runSilentBackgroundCheck(nowMs)
  expect(scheduler.computeNextWakeupAt(nowMs)).toBe(nowMs + 5 * 60_000)

  // Attempt 3 (+5m) fails -> backoff 15m
  nowMs += 5 * 60_000
  await scheduler.runSilentBackgroundCheck(nowMs)
  expect(scheduler.computeNextWakeupAt(nowMs)).toBe(nowMs + 15 * 60_000)

  // Attempt 4 (+15m) fails -> reaches max attempts (4) -> falls back to tomorrow 23:00
  nowMs += 15 * 60_000
  await scheduler.runSilentBackgroundCheck(nowMs)
  expect(scheduler.computeNextWakeupAt(nowMs)).toBe(tomorrowDiaryAt)

  // Next day: retry succeeds and clears retry entry cleanly
  nowMs = new Date(2026, 10, 30, 23, 15, 0).getTime()
  await store.applyLife(
    { kind: 'diary', date: '2026-11-30', text: '次日日记完成。', moodLabel: '宁静' },
    { human: true },
    signal(),
  )
  await scheduler.runSilentBackgroundCheck(nowMs)
  expect(scheduler.computeNextWakeupAt(nowMs)).toBe(nowMs + 5 * 60_000)
  dreamResult = { committed: [], drafts: [] }
  nowMs += 5 * 60_000
  await scheduler.runSilentBackgroundCheck(nowMs)
  expect(scheduler.dreamConsolidatedDay(h.rootA.session.id)).toBe('2026-11-30')
  expect(scheduler.computeNextWakeupAt(nowMs)).toBe(new Date(2026, 11, 1, 23, 0, 0, 0).getTime())
})

it('prevents concurrent maybeConsolidateDream TOCTOU runs across resolveModelInfo await and preserves lastDreamDay on in-flight skip', async () => {
  const h = await createRuntimeFixture()
  await h.disposeRootB()
  const nowMs = new Date(2026, 11, 1, 23, 15, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(nowMs)

  let releaseModelInfo!: () => void
  const modelInfoGate = new Promise<void>((resolveGate) => { releaseModelInfo = resolveGate })
  let modelInfoCalls = 0
  const origResolve = h.ctx.llm.resolveModelInfo.bind(h.ctx.llm)
  vi.spyOn(h.ctx.llm, 'resolveModelInfo').mockImplementation(async (provider, model, sig) => {
    modelInfoCalls += 1
    if (modelInfoCalls === 1) await modelInfoGate
    return await origResolve(provider, model, sig)
  })

  let consolidateCalls = 0
  let nextOutcome: { committed: unknown[]; drafts: unknown[]; skippedReason?: string } = { committed: [], drafts: [] }
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
    Reflect.apply(provideFn, h.ctx, ['avenloMemoryConsolidate', {
      hasUnconsolidatedCues: () => true,
      consolidateDream: async () => {
        consolidateCalls += 1
        return nextOutcome
      },
    }])
  }

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'avenlo-core.sqlite'))
  await store.applyLife(
    { kind: 'settings', settings: { scheduleEnabled: false, dayplanEnabled: false, reviewEnabled: false, diaryEnabled: true, diaryHour: 23 } },
    { human: true },
    signal(),
  )
  await store.applyLife(
    { kind: 'diary', date: '2026-12-01', text: '并发做梦竞态验证。', moodLabel: '宁静' },
    { human: true },
    signal(),
  )
  const arbiter = new AttentionArbiter({ now: () => nowMs, readProactivity: () => 80 })
  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(h.ctx, store, lifetime.signal)
  const scheduler = new CompanionLifeScheduler(h.ctx, store, bridge, lifetime.signal, undefined, { arbiter })
  scheduler.clearBootGrace()
  cleanups.push(async () => {
    await scheduler.dispose()
    arbiter.dispose()
    bridge.dispose()
  })

  // Start two concurrent maybeConsolidateDream calls during the resolveModelInfo await window
  const maybeConsolidate = Reflect.get(scheduler, 'maybeConsolidateDream') as (sid: string, now?: number) => Promise<boolean>
  const run1 = maybeConsolidate.call(scheduler, h.rootA.session.id, nowMs)
  await vi.waitFor(() => { expect(modelInfoCalls).toBe(1) })
  const run2 = maybeConsolidate.call(scheduler, h.rootA.session.id, nowMs)

  // Second caller must short-circuit synchronously before calling resolveModelInfo or consolidateDream
  expect(await run2).toBe(false)
  expect(modelInfoCalls).toBe(1)
  releaseModelInfo()
  expect(await run1).toBe(true)
  expect(consolidateCalls).toBe(1)
  expect(scheduler.dreamConsolidatedDay(h.rootA.session.id)).toBe('2026-12-01')

  // On next day, an 'in-flight' skip from memory store must NOT delete an existing lastDreamDay or leak reserved budget
  const day2Ms = new Date(2026, 11, 2, 23, 15, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(day2Ms)
  const lastDreamMap = Reflect.get(scheduler, 'lastDreamDayBySession') as Map<string, string>
  nextOutcome = { committed: [], drafts: [], skippedReason: 'in-flight' }
  const origConsolidate = Reflect.get(h.ctx.get('avenloMemoryConsolidate') as object, 'consolidateDream') as () => Promise<unknown>
  Reflect.set(h.ctx.get('avenloMemoryConsolidate') as object, 'consolidateDream', async () => {
    // Simulate a sibling path completing today's dream before this call gets 'in-flight'
    lastDreamMap.set(h.rootA.session.id, '2026-12-02')
    return await origConsolidate()
  })
  expect(await maybeConsolidate.call(scheduler, h.rootA.session.id, day2Ms)).toBe(false)
  expect(scheduler.dreamConsolidatedDay(h.rootA.session.id)).toBe('2026-12-02')
  expect(arbiter.getBackgroundLlmBudget(day2Ms).usedCalls).toBe(0)
})

it('fails closed in maybeConsolidateDream when model/resolveModelInfo is missing, bills returned or conservative non-zero tokens, and settles cross-midnight with fresh Date.now()', async () => {
  const h = await createRuntimeFixture()
  await h.disposeRootB()
  let clock = Date.UTC(2026, 11, 3, 23, 59, 55)
  vi.spyOn(Date, 'now').mockImplementation(() => clock)

  let nextDreamOutcome: Record<string, unknown> = { committed: [], drafts: [], usedTokens: 420 }
  let currentDefaultSelection: { provider: string; model: string } | undefined = { provider: 'mock', model: 'mock' }
  let onDreamStart: (() => void) | undefined
  let dreamGate: Promise<void> | undefined
  let dreamCalls = 0
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => currentDefaultSelection,
    }])
    Reflect.apply(provideFn, h.ctx, ['avenloMemoryConsolidate', {
      hasUnconsolidatedCues: () => true,
      consolidateDream: async () => {
        dreamCalls += 1
        onDreamStart?.()
        if (dreamGate !== undefined) await dreamGate
        return nextDreamOutcome
      },
    }])
  }

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'avenlo-core.sqlite'))
  const arbiter = new AttentionArbiter({ now: () => clock, readProactivity: () => 80 })
  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(h.ctx, store, lifetime.signal)
  const scheduler = new CompanionLifeScheduler(h.ctx, store, bridge, lifetime.signal, undefined, { arbiter })
  scheduler.clearBootGrace()
  cleanups.push(async () => {
    await scheduler.dispose()
    arbiter.dispose()
    bridge.dispose()
  })

  const maybeConsolidate = Reflect.get(scheduler, 'maybeConsolidateDream') as (sid: string, now?: number) => Promise<boolean>

  // 1. Missing llm.resolveModelInfo MUST fail closed (never acquire permit or invoke consolidateDream)
  const permitSpy = vi.spyOn(arbiter, 'acquireBackgroundLlmPermit')
  const origResolveDesc = Object.getOwnPropertyDescriptor(h.ctx.llm, 'resolveModelInfo')
  Object.defineProperty(h.ctx.llm, 'resolveModelInfo', { value: undefined, configurable: true, writable: true })
  try {
    expect(await maybeConsolidate.call(scheduler, h.rootA.session.id, clock)).toBe(false)
    expect(permitSpy).not.toHaveBeenCalled()
    expect(dreamCalls).toBe(0)
  } finally {
    if (origResolveDesc !== undefined) Object.defineProperty(h.ctx.llm, 'resolveModelInfo', origResolveDesc)
    else Reflect.deleteProperty(h.ctx.llm, 'resolveModelInfo')
  }

  // 2. Missing provider/modelId MUST fail closed
  const origRootProvider = h.rootA.options.provider
  const origRootModel = h.rootA.options.model
  currentDefaultSelection = undefined
  Reflect.set(h.rootA.options, 'provider', '')
  Reflect.set(h.rootA.options, 'model', '')
  try {
    expect(await maybeConsolidate.call(scheduler, h.rootA.session.id, clock)).toBe(false)
    expect(permitSpy).not.toHaveBeenCalled()
    expect(dreamCalls).toBe(0)
  } finally {
    Reflect.set(h.rootA.options, 'provider', origRootProvider)
    Reflect.set(h.rootA.options, 'model', origRootModel)
    currentDefaultSelection = { provider: 'mock', model: 'mock' }
  }

  // 3. Explicit usedTokens returned by consolidateDream; cross-midnight settles against Day 1, not Day 2 budget
  let releaseDream!: () => void
  dreamGate = new Promise<void>((resolveGate) => { releaseDream = resolveGate })
  let dreamEntered!: () => void
  const enteredPromise = new Promise<void>((resolveEnter) => { dreamEntered = resolveEnter })
  onDreamStart = () => { dreamEntered() }

  const usageSpy = vi.spyOn(arbiter, 'recordBackgroundLlmUsage')
  const day1Late = clock
  const day2Early = Date.UTC(2026, 11, 4, 0, 0, 5)
  const crossMidnightRun = maybeConsolidate.call(scheduler, h.rootA.session.id, day1Late)
  await enteredPromise
  clock = day2Early
  releaseDream()
  expect(await crossMidnightRun).toBe(true)
  expect(usageSpy).toHaveBeenCalledWith(420, day2Early, expect.any(String))
  expect(arbiter.getBackgroundLlmBudget(day2Early)).toMatchObject({
    day: '2026-12-04',
    usedCalls: 0,
    usedTokens: 0,
  })

  // 4. Dispatched consolidateDream omitting token count bills conservative non-zero estimate (NOT 0)
  clock = Date.UTC(2026, 11, 5, 23, 15, 0)
  dreamGate = undefined
  onDreamStart = undefined
  nextDreamOutcome = { committed: [], drafts: [] }
  expect(await maybeConsolidate.call(scheduler, h.rootA.session.id, clock)).toBe(true)
  expect(arbiter.getBackgroundLlmBudget(clock).usedCalls).toBe(1)
  expect(arbiter.getBackgroundLlmBudget(clock).usedTokens).toBeGreaterThan(0)
})

it('defers wakeup to nextLocalMidnight on pre-check modelCheck.issue and awaits in-flight scheduled maybeConsolidateDream in dispose()', async () => {
  const h = await createRuntimeFixture()
  await h.disposeRootB()
  const nowMs = new Date(2026, 11, 6, 23, 15, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(nowMs)

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'avenlo-core.sqlite'))
  await store.applyLife(
    { kind: 'settings', settings: { scheduleEnabled: false, dayplanEnabled: false, reviewEnabled: false, diaryEnabled: true, diaryHour: 23 } },
    { human: true },
    signal(),
  )

  let dreamStarted!: () => void
  const dreamStartedPromise = new Promise<void>((resolveStart) => { dreamStarted = resolveStart })
  let finishDream!: () => void
  const dreamWait = new Promise<void>((resolveDone) => { finishDream = resolveDone })
  let dreamSignalAborted = false
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
    Reflect.apply(provideFn, h.ctx, ['avenloMemoryConsolidate', {
      hasUnconsolidatedCues: () => true,
      consolidateDream: async (_sid: string, _day: string, dreamSig?: AbortSignal) => {
        dreamStarted()
        dreamSig?.addEventListener('abort', () => { dreamSignalAborted = true }, { once: true })
        await dreamWait
        return { committed: [], drafts: [] }
      },
    }])
  }

  const arbiter = new AttentionArbiter({ now: () => nowMs, readProactivity: () => 80 })
  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(h.ctx, store, lifetime.signal)
  const scheduler = new CompanionLifeScheduler(h.ctx, store, bridge, lifetime.signal, undefined, {
    arbiter,
    disposeTimeoutMs: 2_000,
  })
  scheduler.clearBootGrace()
  cleanups.push(async () => {
    finishDream()
    await scheduler.dispose()
    arbiter.dispose()
    bridge.dispose()
  })

  // 1. Pre-check modelCheck.issue (static credential error) MUST defer to nextLocalMidnight instead of 60s
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const expectedMidnight = new Date(2026, 11, 7, 0, 0, 0, 0).getTime()
  const resolveModelSpy = vi.spyOn(h.ctx.llm, 'resolveModelInfo').mockRejectedValue(
    Object.assign(new Error('missing api key'), { code: 'MISSING_CREDENTIAL' }),
  )
  await scheduler.runSilentBackgroundCheck(nowMs)
  expect(scheduler.computeNextWakeupAt(nowMs)).toBe(expectedMidnight)
  // Subsequent suppressedConfigError short-circuit also keeps nextLocalMidnight
  await scheduler.runSilentBackgroundCheck(nowMs + 70_000)
  expect(scheduler.computeNextWakeupAt(nowMs + 70_000)).toBe(expectedMidnight)
  expect(warnSpy).toHaveBeenCalledTimes(1)
  resolveModelSpy.mockRestore()
  await scheduler.sync()

  // 2. Fire-and-forget scheduleDreamAfterSettle -> maybeConsolidateDream MUST be awaited by dispose()
  const scheduleDream = Reflect.get(scheduler, 'scheduleDreamAfterSettle') as (sid: string) => void
  scheduleDream.call(scheduler, h.rootA.session.id)
  await dreamStartedPromise

  let disposeDone = false
  const disposePromise = scheduler.dispose().then(() => { disposeDone = true })
  await new Promise(resolve => setTimeout(resolve, 25))
  expect(dreamSignalAborted).toBe(true)
  expect(disposeDone).toBe(false)

  finishDream()
  await disposePromise
  expect(disposeDone).toBe(true)
})

it('resolves AuxiliaryModel slots for silent model probes and dream permit instead of blocking on a reasoning primary model', async () => {
  const h = await createRuntimeFixture()
  await h.disposeRootB()
  const auxSvc = h.ctx.get('auxiliaryModel')
  if (auxSvc === undefined) throw new Error('expected auxiliaryModel service')
  const offLife = auxSvc.registerPreference('avenlo-companion-life', () => ({
    model: { provider: 'mock', model: 'fast-aux' },
  }))
  const offDream = auxSvc.registerPreference('avenlo-memory', () => ({
    model: { provider: 'mock', model: 'fast-aux' },
  }))

  let dreamCalls = 0
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'opaque-reasoning-model' }),
    }])
    Reflect.apply(provideFn, h.ctx, ['avenloMemoryConsolidate', {
      hasUnconsolidatedCues: () => true,
      consolidateDream: async () => {
        dreamCalls += 1
        return { committed: [], drafts: [], usedTokens: 180 }
      },
    }])
  }
  Reflect.set(h.rootA.options, 'provider', 'mock')
  Reflect.set(h.rootA.options, 'model', 'opaque-reasoning-model')

  const resolveSpy = vi.spyOn(h.ctx.llm, 'resolveModelInfo').mockImplementation((async (_provider: string, model: string) => {
    if (model === 'opaque-reasoning-model') {
      return { id: model, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }
    }
    return { id: model }
  }) as never)

  // 1. Silent availability probe checks the resolved AuxiliaryModel slot (`mock/fast-aux`), not the primary reasoning model
  const probe = await inspectSilentModelAvailability(h.ctx, h.rootA)
  expect(probe.available).toBe(true)
  expect(resolveSpy).toHaveBeenCalledWith('mock', 'fast-aux', undefined)

  // 2. Dream consolidation permit checks `avenlo-memory` auxiliary slot (`mock/fast-aux`) and succeeds despite reasoning primary
  const nowMs = new Date(2026, 11, 8, 23, 15, 0).getTime()
  const store = await CompanionStore.open(join(h.root, 'avenlo', 'avenlo-core.sqlite'))
  const arbiter = new AttentionArbiter({ now: () => nowMs, readProactivity: () => 80 })
  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(h.ctx, store, lifetime.signal)
  const scheduler = new CompanionLifeScheduler(h.ctx, store, bridge, lifetime.signal, undefined, { arbiter })
  scheduler.clearBootGrace()
  cleanups.push(async () => {
    offLife()
    offDream()
    await scheduler.dispose()
    arbiter.dispose()
    bridge.dispose()
  })

  const maybeConsolidate = Reflect.get(scheduler, 'maybeConsolidateDream') as (sid: string, now?: number) => Promise<boolean>
  expect(await maybeConsolidate.call(scheduler, h.rootA.session.id, nowMs)).toBe(true)
  expect(dreamCalls).toBe(1)

  // 3. Removing auxiliary override falls back to mandatory-reasoning primary and blocks fail-closed next day
  offDream()
  const nextDay = new Date(2026, 11, 9, 23, 15, 0).getTime()
  expect(await maybeConsolidate.call(scheduler, h.rootA.session.id, nextDay)).toBe(false)
  expect(dreamCalls).toBe(1)
})

it('[R4 P1-4] includes AuxiliarySlot route in modelKey so fixing only the auxiliary model clears suppressedConfigError and unblocks silent generation', async () => {
  const h = await createRuntimeFixture()
  await h.disposeRootB()
  const auxSvc = h.ctx.get('auxiliaryModel')
  if (auxSvc === undefined) throw new Error('expected auxiliaryModel service')

  let auxRoute = { provider: 'mock', model: 'bad-aux' }
  const offLife = auxSvc.registerPreference('avenlo-companion-life', () => ({ model: auxRoute }))

  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'primary-model' }),
    }])
  }
  Reflect.set(h.rootA.options, 'provider', 'mock')
  Reflect.set(h.rootA.options, 'model', 'primary-model')

  const resolveSpy = vi.spyOn(h.ctx.llm, 'resolveModelInfo').mockImplementation((async (_provider: string, model: string) => {
    if (model === 'bad-aux') {
      const err = new Error('missing api key for bad-aux') as Error & { code: string }
      err.code = 'MISSING_CREDENTIAL'
      throw err
    }
    return { id: model }
  }) as never)

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'avenlo-core.sqlite'))
  await store.applyLife(
    { kind: 'settings', settings: { scheduleEnabled: false, dayplanEnabled: false, reviewEnabled: false, diaryEnabled: true, diaryHour: 22 } },
    { human: true },
    signal(),
  )
  const nowMs = new Date(2026, 11, 10, 22, 15, 0).getTime()
  vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
  const arbiter = new AttentionArbiter({ now: () => nowMs, readProactivity: () => 80 })
  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(h.ctx, store, lifetime.signal)
  const genSpy = vi.spyOn(bridge, 'generateSilently').mockResolvedValue({
    ok: true,
    command: { kind: 'diary', date: '2026-12-10', text: '辅助模型恢复后的日记', moodLabel: '平实' },
  } as never)
  const scheduler = new CompanionLifeScheduler(h.ctx, store, bridge, lifetime.signal, undefined, { arbiter })
  scheduler.clearBootGrace()
  cleanups.push(async () => {
    offLife()
    await scheduler.dispose()
    arbiter.dispose()
    bridge.dispose()
  })

  // 1. Broken auxiliary route sets suppressedConfigError with auxiliary route embedded in modelKey
  const probeBroken = await inspectSilentModelAvailability(h.ctx, h.rootA)
  expect(probeBroken.available).toBe(false)
  expect(probeBroken.modelKey).toContain('|aux:mock:bad-aux')

  resolveSpy.mockClear()
  await scheduler.runSilentBackgroundCheck(nowMs)
  expect(genSpy).not.toHaveBeenCalled()
  const probesAfterFirstFail = resolveSpy.mock.calls.length

  // 2. Re-running with the same broken auxiliary route stays short-circuited
  await scheduler.runSilentBackgroundCheck(nowMs + 30_000)
  expect(resolveSpy.mock.calls.length).toBe(probesAfterFirstFail)
  expect(genSpy).not.toHaveBeenCalled()

  // 3. Fixing ONLY the auxiliary model (primary model untouched) changes modelKey, clears suppression, and generates
  auxRoute = { provider: 'mock', model: 'good-aux' }
  await scheduler.runSilentBackgroundCheck(nowMs + 60_000)
  expect(resolveSpy).toHaveBeenCalledWith('mock', 'good-aux', expect.anything())
  expect(genSpy).toHaveBeenCalledTimes(1)
})

it('blocks idle schedule evolution without new activity/drift, enforces 72h default cadence, and blocks review-monthly with < 3 diaries', async () => {
  const h = await createRuntimeFixture()
  await h.disposeRootA()
  await h.disposeRootB()
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
  }

  const generatedKinds: string[] = []
  h.adapter.replyText = (request) => {
    const promptText = request.messages.flatMap(m => m.content).map(p => (p.type === 'text' ? p.text : '')).join('\n')
    if (promptText.includes('模拟作息演化')) {
      generatedKinds.push('schedule')
      return JSON.stringify({ wakeHour: 8, sleepHour: 23, note: '作息演化完成', blocks: [{ start: 8, end: 12, text: '上午专注' }] })
    }
    if (promptText.includes('模拟月复盘')) {
      generatedKinds.push('monthly')
      return JSON.stringify({ text: '本月复盘：记录充实。' })
    }
    generatedKinds.push('other')
    return JSON.stringify({ text: '默认正文', moodLabel: '平静' })
  }

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'avenlo-core.sqlite'))
  await store.applyLife(
    {
      kind: 'settings',
      settings: {
        scheduleEnabled: true,
        scheduleEvolveHours: 24,
        dayplanEnabled: false,
        diaryEnabled: false,
        reviewEnabled: true,
        reviewWeeklyDay: 6,
        reviewMonthlyDay: 1,
        diaryHour: 23,
      },
    },
    { human: true },
    signal(),
  )

  const rhythmRef: {
    current?: {
      sampleDays: number
      totalBuckets: number
      activeStartHour: number | null
      activeEndHour: number | null
      peakFocusHours: number[]
      peakRelaxHours: number[]
      pacingHint: string
    }
  } = {}
  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(h.ctx, store, lifetime.signal)
  const scheduler = new CompanionLifeScheduler(h.ctx, store, bridge, lifetime.signal, undefined, {
    readUserRhythm: () => rhythmRef.current,
  })
  scheduler.clearBootGrace()
  cleanups.push(async () => {
    await scheduler.dispose()
    bridge.dispose()
  })

  // 1. 0 互动 + 0 日记：2026-12-01 23:30（周二，早于周六 reviewWeeklyDay）不得空跑 schedule 与 review-monthly
  const dec1Night = new Date(2026, 11, 1, 23, 30, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(dec1Night)
  await scheduler.runSilentBackgroundCheck(dec1Night)
  expect(generatedKinds).toEqual([])

  // 2. 写入 2 篇日记（< 3 篇）：触发了新互动 -> 允许首次 schedule 演化，但 review-monthly 仍必须门控跳过！
  await store.applyLife({ kind: 'diary', date: '2026-12-01', text: '第一篇真实日记', moodLabel: '平静' }, { human: true }, signal())
  await store.applyLife({ kind: 'diary', date: '2026-12-02', text: '第二篇真实日记', moodLabel: '平稳' }, { human: true }, signal())
  const dec2Morning = new Date(2026, 11, 2, 10, 0, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(dec2Morning)
  await scheduler.runSilentBackgroundCheck(dec2Morning)
  expect(generatedKinds).toEqual(['schedule'])

  // 3. 24h 后（2026-12-03 10:00）即使有 24h 默认配置且新增互动，因未达 72h 间隔且无作息漂移 -> 不重复空跑 schedule
  const dec3Morning = new Date(2026, 11, 3, 10, 0, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(dec3Morning)
  await store.applyLife({ kind: 'diary', date: '2026-12-03', text: '第三篇真实日记', moodLabel: '明朗' }, { human: true }, signal())
  await scheduler.runSilentBackgroundCheck(dec3Morning)
  // 当月已满 3 篇真实日记且已过 1 号 -> 仅触发 review-monthly，不重复空跑 schedule
  expect(generatedKinds).toEqual(['schedule', 'monthly'])

  // 4. 检测到真实作息漂移（activeStartHour=11 vs wakeHour=8, >= 2h）-> 24h 后放行 schedule 演化
  rhythmRef.current = {
    sampleDays: 3,
    totalBuckets: 12,
    activeStartHour: 11,
    activeEndHour: 1,
    peakFocusHours: [14, 15],
    peakRelaxHours: [23],
    pacingHint: '近期起居整体后移',
  }
  const dec4Morning = new Date(2026, 11, 4, 10, 0, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(dec4Morning)
  await scheduler.runSilentBackgroundCheck(dec4Morning)
  expect(generatedKinds).toEqual(['schedule', 'monthly', 'schedule'])
})
