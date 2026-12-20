/** 搭子模拟生活全静默调度器、历史托管任务清理、5 槽位后台静默生成与 Owner Remote 契约测试。 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { CompanionGenerationBridge } from '../src/generation.ts'
import * as companion from '../src/index.ts'
import { defaultLifeSettings, normalizeAutoScheduleSettings } from '../src/life.ts'
import { COMPANION_SCHEDULE_PREFIX, CompanionLifeScheduler } from '../src/life-scheduler.ts'
import { CompanionStore } from '../src/store.ts'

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
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-life-scheduler-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', root)
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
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
  const settingsPath = join(h.root, 'avenlo', 'companion', 'life-settings.json')
  expect(JSON.parse(await readFile(settingsPath, 'utf8'))).toEqual(defaultLifeSettings())
  // 全静默化后：绝不向自动化任务（ScheduleService）创建任何 avenlo-companion:* 任务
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
    parentAgent: h.rootA,
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  await expect(h.owner.configureAutoSchedule(true, child.agent.session.id, signal())).rejects.toThrow(/存活的主会话/u)
  await child.dispose()

  const autoSelected = await h.owner.configureAutoSchedule(true, null, signal())
  expect(autoSelected).toEqual({ autoScheduleEnabled: true, autoScheduleSessionId: null })
  expect(h.schedule.tasks.size).toBe(0)
})

it('removes historical residual avenlo-companion:* tasks on sync without creating tasks or touching user tasks', async () => {
  const h = await createRuntimeFixture()
  // 用户在同一会话自建的普通定时任务不得被误删。
  const userTask = await h.schedule.create(h.rootA.session.id, {
    title: '用户自己的喝水提醒',
    prompt: '喝一杯温水',
    daily: { time: '10:00:00.000', time_zone: 'UTC' },
  })
  // 模拟升级前遗留的 5 条 avenlo-companion:* 历史任务（分布在不同会话）
  for (const [idx, slot] of (['diary', 'dayplan', 'review-weekly', 'review-monthly', 'schedule'] as const).entries()) {
    const sid = idx % 2 === 0 ? h.rootA.session.id : h.rootB.session.id
    await h.schedule.create(sid, {
      title: `${COMPANION_SCHEDULE_PREFIX}${slot}`,
      prompt: `[${COMPANION_SCHEDULE_PREFIX}${slot}] legacy`,
      daily: { time: '23:00:00.000', time_zone: 'UTC' },
    })
  }
  h.schedule.createdCalls.length = 0

  const enabled = await h.owner.configureAutoSchedule(true, null, signal())
  expect(enabled).toEqual({ autoScheduleEnabled: true, autoScheduleSessionId: null })
  expect([...h.schedule.tasks.values()].filter(item => item.title.startsWith(COMPANION_SCHEDULE_PREFIX))).toEqual([])
  expect(h.schedule.createdCalls).toEqual([])
  expect(h.schedule.tasks.has(userTask.id)).toBe(true)

  // 即使绑定到具体会话再关闭、销毁或卸载插件，也全程零新建且保留用户任务
  await h.owner.configureAutoSchedule(true, h.rootB.session.id, signal())
  expect(h.schedule.createdCalls).toEqual([])
  await h.disposeRootB()
  await h.owner.configureAutoSchedule(false, null, signal())
  await h.provider.dispose()
  expect([...h.schedule.tasks.values()].filter(item => item.title.startsWith(COMPANION_SCHEDULE_PREFIX))).toEqual([])
  expect(h.schedule.tasks.has(userTask.id)).toBe(true)
})

it('enforces all execution skip guards (disabled, silent, dnd, voice-active, model-unavailable) and triggers silently even with zero open sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-scheduler-guards-'))
  cleanups.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-scheduler-guards-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true })
  })
  const store = await CompanionStore.open(join(root, 'persona.json'))
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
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
  expect(ctx.agents.roots()).toHaveLength(0)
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
  expect(h.ctx.agents.roots()).toHaveLength(0)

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
  const store = await CompanionStore.open(join(h.root, 'avenlo', 'companion', 'persona.json'))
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

it('coalesces overlapping high-frequency sync() bursts into single-flight plus one dirty rerun and deletes legacy tasks', async () => {
  const h = await createRuntimeFixture()
  await h.schedule.create(h.rootA.session.id, {
    title: `${COMPANION_SCHEDULE_PREFIX}diary`,
    prompt: 'legacy diary',
    daily: { time: '23:00:00.000', time_zone: 'UTC' },
  })

  let catalogCalls = 0
  let releaseFirstPass: (() => void) | undefined
  const firstPassEntered = Promise.withResolvers<undefined>()
  const originalCatalog = h.schedule.catalog.bind(h.schedule)
  const catalogSpy = vi.spyOn(h.schedule, 'catalog').mockImplementation(async () => {
    catalogCalls += 1
    if (catalogCalls === 1) {
      firstPassEntered.resolve(undefined)
      await new Promise<void>((resolveGate) => {
        releaseFirstPass = resolveGate
      })
    }
    return originalCatalog()
  })

  const lifetime = new AbortController()
  const store = await CompanionStore.open(join(h.root, 'avenlo', 'companion', 'persona.json'))
  const bridge = new CompanionGenerationBridge(h.ctx, store, lifetime.signal)
  const isolatedScheduler = new CompanionLifeScheduler(h.ctx, store, bridge, lifetime.signal)
  cleanups.push(async () => {
    await isolatedScheduler.dispose()
    bridge.dispose()
  })
  // Wait for constructor initial sync to block inside pass #1
  await firstPassEntered.promise

  // Update settings while pass #1 is in flight and fire 15 overlapping sync() calls
  await store.applyLife({ kind: 'settings', settings: { diaryHour: 20 } }, { human: true }, signal())
  const burstPromises = Array.from({ length: 15 }, () => isolatedScheduler.sync())

  // An aborted caller rejects promptly without breaking the shared coalesced batch
  const abortedCaller = new AbortController()
  const abortedSync = isolatedScheduler.sync(abortedCaller.signal)
  abortedCaller.abort(new Error('caller cancelled'))
  await expect(abortedSync).rejects.toThrow('caller cancelled')

  releaseFirstPass?.()
  await Promise.all(burstPromises)

  // Pass #1 (in-flight) + Pass #2 (single coalesced dirty rerun) = 2 total catalog passes instead of 16+
  expect(catalogCalls).toBe(2)
  expect([...h.schedule.tasks.values()].filter(item => item.title.startsWith(COMPANION_SCHEDULE_PREFIX))).toEqual([])
  catalogSpy.mockRestore()
})

it('generates and persists dayplan and diary silently via ctx.llm + agentDefaultModel with zero open sessions, without creating sessions or calling agent.followup, and keeps ambientNow.summary free of [模拟]', async () => {
  const h = await createRuntimeFixture()
  const followupSpyA = vi.spyOn(h.rootA, 'followup')
  const followupSpyB = vi.spyOn(h.rootB, 'followup')
  await h.disposeRootA()
  await h.disposeRootB()
  expect(h.ctx.agents.roots()).toHaveLength(0)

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

  expect(h.ctx.agents.roots()).toHaveLength(0)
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

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'companion', 'persona.json'))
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

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'companion', 'persona.json'))
  await store.applyLife(
    { kind: 'settings', settings: { scheduleEnabled: false, dayplanEnabled: false, diaryEnabled: true, reviewWeeklyDay: 3, reviewMonthlyDay: 5, diaryHour: 23 } },
    { human: true },
    signal(),
  )
  // 当天日记提前由主人写完，但当天尚未触发过睡前巩固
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

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'companion', 'persona.json'))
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

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'companion', 'persona.json'))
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

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'companion', 'persona.json'))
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

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'companion', 'persona.json'))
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

  const store = await CompanionStore.open(join(h.root, 'avenlo', 'companion', 'persona.json'))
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
  const ephSpy = vi.spyOn(h.rootA, 'tryGenerateEphemeral').mockImplementation(() => new Promise(() => {}))
  await scheduler.runSilentBackgroundCheck(hungCheckNow)
  expect(store.lifeOverview('2026-11-26').diary).toEqual([])

  // Subsequent check after cooldown is NOT wedged by stale inFlightCheck and succeeds once model recovers
  ephSpy.mockResolvedValueOnce({
    kind: 'text',
    text: JSON.stringify({ text: '超时恢复后的正常日记。', moodLabel: '平实' }),
  })
  await scheduler.runSilentBackgroundCheck(hungCheckNow + 6 * 60_000)
  expect(store.lifeOverview('2026-11-26').diary).toHaveLength(1)

  // 2) Calling dispose() while a silent check is hung must settle promptly without hanging
  const nextNight = new Date(2026, 10, 27, 23, 15, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(nextNight)
  ephSpy.mockImplementation(() => new Promise(() => {}))
  const inFlight = scheduler.runSilentBackgroundCheck(nextNight)
  await expect(scheduler.dispose()).resolves.toBeUndefined()
  await inFlight
})
