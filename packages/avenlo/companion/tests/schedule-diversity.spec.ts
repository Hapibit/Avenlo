import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { computeAmbientNow } from '../src/ambient.ts'
import type { BodyOverview } from '../src/body-state.ts'
import { HomeBodyStore } from '../src/body-store.ts'
import { CompanionGenerationBridge } from '../src/generation.ts'
import { builtinDayPlan, builtinLifeSource, defaultLifeSettings, defaultSchedule, type DayPlan, type LifeOverview } from '../src/life.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CompanionStore } from '../src/store.ts'

class IdleAdapter extends LlmAdapter {
  override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '{}' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: (() => Promise<void>)[] = []
const signal = () => new AbortController().signal

afterEach(async () => {
  closeAllCompanionCoreDbs()
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

async function makeTempDir(prefix = 'avenlo-schedule-diversity-'): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + prefix)) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true })
  })
  return root
}

describe('companion daily schedule diversity (M3)', () => {
  it('generates 7-day diverse builtinDayPlan archetypes, multi-scene locations, seasonal texture, and strict weekday/weekend invariants', () => {
    const now = Date.UTC(2026, 10, 23, 8, 0, 0)
    const weekDates = [
      '2026-11-23', // Mon
      '2026-11-24', // Tue
      '2026-11-25', // Wed
      '2026-11-26', // Thu
      '2026-11-27', // Fri
      '2026-11-28', // Sat
      '2026-11-29', // Sun
    ]

    const plans = weekDates.map(date => builtinDayPlan(date, now))
    const allWeekLocations = new Set<string>()
    const allMorningActivities = new Set<string>()
    const allAfternoonActivities = new Set<string>()

    for (let i = 0; i < plans.length; i++) {
      const plan = plans[i]!
      const weekday = new Date(`${plan.date}T12:00:00Z`).getUTCDay()
      const weekend = weekday === 0 || weekday === 6

      expect(plan.source).toBe(builtinLifeSource)
      expect(plan.items.length).toBeGreaterThanOrEqual(8)
      expect(plan.items.length).toBeLessThanOrEqual(10)
      expect(plan.items[0]!.start).toBe('00:00')
      expect(plan.items.at(-1)!.end).toBe('24:00')
      for (let j = 1; j < plan.items.length; j++) {
        expect(plan.items[j]!.start).toBe(plan.items[j - 1]!.end)
      }

      if (weekend) {
        expect(plan.dayType).toBe('周末松弛日常')
        expect(plan.items[0]).toMatchObject({ start: '00:00', end: '08:30', activity: '夜间睡眠' })
      } else {
        expect(plan.dayType).toBe('工作日日常')
        expect(plan.items[0]).toMatchObject({ start: '00:00', end: '08:00', activity: '夜间睡眠' })
        expect(plan.items.at(-1)).toMatchObject({ start: '23:00', end: '24:00', activity: '夜间休息' })
      }

      if (i > 0) {
        expect(plan.title).not.toBe(plans[i - 1]!.title)
      }

      const dayLocations = new Set(plan.items.map(item => item.location))
      expect(dayLocations.size).toBeGreaterThanOrEqual(4)
      for (const item of plan.items) {
        expect(item.location.length).toBeGreaterThan(0)
        if (!item.activity.includes('睡眠') && !item.activity.includes('夜间休息') && !item.activity.includes('入睡')) {
          allWeekLocations.add(item.location)
        }
      }
      allMorningActivities.add(plan.items[2]!.activity)
      allAfternoonActivities.add(plan.items[4]!.activity)
    }

    expect(allWeekLocations.size).toBeGreaterThanOrEqual(6)
    expect(allWeekLocations).toContain('窗边书桌')
    expect(allWeekLocations).toContain('阳台绿植角')
    expect(allWeekLocations).toContain('街角咖啡馆')
    expect(allWeekLocations).toContain('社区旧书店')
    expect(allMorningActivities.size).toBeGreaterThanOrEqual(5)
    expect(allAfternoonActivities.size).toBeGreaterThanOrEqual(5)
    const fullWeekText = plans.flatMap(p => p.items.map(item => `${item.location}:${item.detail}`)).join('\n')
    expect(fullWeekText).not.toContain('拉上窗帘调暗灯光')
    expect(fullWeekText).not.toContain('不熬夜透支精神')
    expect(fullWeekText).toContain('豆光烘焙')
    expect(fullWeekText).toContain('洋桔梗')
    expect(fullWeekText).toContain('番茄肥牛锅')

    // Seasonal texture varies across Spring / Summer / Autumn / Winter
    const spring = builtinDayPlan('2026-04-15', now)
    const summer = builtinDayPlan('2026-07-15', now)
    const autumn = builtinDayPlan('2026-10-14', now)
    const winter = builtinDayPlan('2026-01-14', now)
    expect(spring.hint).toContain('春日')
    expect(summer.hint).toContain('夏日')
    expect(autumn.hint).toContain('秋日')
    expect(winter.hint).toContain('冬日')
    expect(new Set([spring.items[1]!.detail, summer.items[1]!.detail, autumn.items[1]!.detail, winter.items[1]!.detail]).size).toBe(4)
  })

  it('keeps computeAmbientNow intra-slot deterministic while synthesizing multi-scene locations and quantized body/life adaptations', async () => {
    const dir = await makeTempDir()
    const bodyStore = await HomeBodyStore.open(dir)
    const day = '2026-11-23'
    const morning = new Date(2026, 10, 23, 10, 15, 0).getTime()
    const baseBody = bodyStore.overview('2026-11', day, { hunger: 0.2, thirst: 0.2, sleepiness: 0.15 }, defaultSchedule(), morning)
    const overview: LifeOverview = {
      settings: defaultLifeSettings(),
      diary: [{ id: 'd-1', date: '2026-11-22', text: '昨晚睡得还行', moodLabel: '轻快', source: 'autonomous', createdAt: 1 }],
      reviews: [],
      promises: [
        { id: 'p-1', text: '下午整理实验数据', dueAt: morning + 30 * 60_000, status: 'pending', source: 'owner-ui', conversation: '', createdAt: 1, doneAt: 0, remindedAt: 0 },
      ],
      schedule: { ...defaultSchedule(), source: builtinLifeSource },
      today: null,
      tomorrow: null,
      history: [],
    }

    const first = computeAmbientNow(overview, baseBody, morning)
    const sameSlotLater = computeAmbientNow(overview, baseBody, morning + 15 * 60_000)
    expect(first).toEqual(sameSlotLater)

    // Sub-threshold floating-point fluctuations in body metrics must NOT cause intra-slot churn
    const baseEnergy = baseBody.derived.find(m => m.key === 'energy')?.value ?? 60
    const jitteredBody: BodyOverview = {
      ...baseBody,
      physical: { ...baseBody.physical, sleepiness: 0.28 },
      derived: baseBody.derived.map(m =>
        m.key === 'energy' ? { ...m, value: Math.max(40, baseEnergy - 3) }
          : m.key === 'irritability' ? { ...m, value: 18 }
            : m,
      ),
    }
    expect(computeAmbientNow(overview, jitteredBody, morning + 15 * 60_000)).toEqual(first)

    // Multi-scene spread across the synthesized routine timeline (not monolithic '虚拟小屋')
    const routineLocations = new Set(first.timeline.filter(t => t.kind === 'routine').map(t => t.location))
    expect(routineLocations.size).toBeGreaterThanOrEqual(4)
    expect([...routineLocations].every(loc => loc === '虚拟小屋')).toBe(false)

    // Quantized body adaptation: sleepy / low energy shifts pacing & avoids strenuous outing
    const lowEnergySleepyBody: BodyOverview = {
      ...baseBody,
      phase: 'period',
      symptoms: ['疲劳', '嗜睡'],
      physical: { ...baseBody.physical, sleepiness: 0.78 },
      derived: baseBody.derived.map(m => (m.key === 'energy' ? { ...m, value: 24 } : m)),
    }
    const lowEnergyView = computeAmbientNow(overview, lowEnergySleepyBody, morning)
    expect(lowEnergyView.activity).not.toBe(first.activity)
    expect(lowEnergyView.activity).toMatch(/放慢节奏|轻省/u)

    // Quantized irritability adaptation
    const irritableBody: BodyOverview = {
      ...baseBody,
      derived: baseBody.derived.map(m => (m.key === 'irritability' ? { ...m, value: 75 } : m)),
    }
    const irritableView = computeAmbientNow(overview, irritableBody, morning)
    expect(irritableView.activity).not.toBe(first.activity)
    expect(irritableView.activity).toMatch(/心气|步调/u)

    // Fallback when today's plan leaves an uncovered gap: no hardcoded '自在待在小屋' or monolithic '虚拟小屋'
    const gappedPlan: DayPlan = {
      date: day,
      dayType: '工作日',
      hint: '',
      generatedAt: new Date(morning).toISOString(),
      changes: [],
      title: '有空档的安排',
      mood: '平静',
      source: 'owner-ui',
      items: [{ start: '00:00', end: '09:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' }],
    }
    const gappedView = computeAmbientNow({ ...overview, today: gappedPlan }, baseBody, morning)
    expect(gappedView.activity).not.toBe('自在待在小屋')
    expect(gappedView.location).not.toBe('虚拟小屋')
    expect(computeAmbientNow({ ...overview, today: gappedPlan }, baseBody, morning + 15 * 60_000)).toEqual(gappedView)
  })

  it('injects 7-day forecast history, D-7 same-weekday anchor, multi-scene prompts, persona/body/promises grounding, and anti-fabrication guard for both dayplan and tomorrow', async () => {
    const root = await makeTempDir('avenlo-gen-diversity-')
    vi.stubEnv('DSH_HOME', root)
    const store = await CompanionStore.open(join(root, 'avenlo-core.sqlite'))
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    ctx.llm.registerAdapter(['mock'], new IdleAdapter())

    const provideFn: unknown = Reflect.get(ctx, 'provide')
    if (typeof provideFn === 'function') {
      Reflect.apply(provideFn, ctx, ['agentDefaultModel', {
        currentSelection: () => ({ provider: 'mock', model: 'mock' }),
      }])
    }

    await store.updatePersona({
      style: {
        playfulness: 75,
        proactivity: 65,
        custom: '喜欢去咖啡馆和旧书店换换脑子，说话简洁直白。',
      },
    }, signal())
    await store.addGrowth({
      text: '偏爱把复杂问题拆成两三步小实验来验证',
      source: '测试显性特质',
      weight: 2,
    }, signal())
    await store.applyLife({ kind: 'promise', text: '晚上记得提醒核对发布清单' }, { human: true }, signal())

    // Seed 8 consecutive prior plans: 2026-11-05 (outside 7-day window for 11-13) through 2026-11-12 (with 11-06 as D-7 Fri anchor)
    const priorDays = [
      { date: '2026-11-05', title: '八天前旧日程', activity: '远古郊外骑行', location: '远郊绿道' },
      { date: '2026-11-06', title: '上周五书店日', activity: '周五旧书摘抄', location: '社区旧书店' },
      { date: '2026-11-07', title: '周六漫游', activity: '周六河畔慢走', location: '河畔小径' },
      { date: '2026-11-08', title: '周日充电', activity: '周日阳台浇花', location: '阳台绿植角' },
      { date: '2026-11-09', title: '周一重启', activity: '周一代码梳理', location: '窗边书桌' },
      { date: '2026-11-10', title: '周二钻研', activity: '周二原型调试', location: '创意工作台' },
      { date: '2026-11-11', title: '周三外逛', activity: '周三旧书翻阅', location: '社区旧书店' },
      { date: '2026-11-12', title: '周四打磨', activity: '周四咖啡写作', location: '街角咖啡馆' },
    ]
    for (const entry of priorDays) {
      await store.applyLife({
        kind: 'dayplan',
        date: entry.date,
        title: entry.title,
        mood: '温和',
        items: [
          { start: '00:00', end: '08:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
          { start: '08:00', end: '23:00', activity: entry.activity, location: entry.location, detail: '认真度过', with: '' },
          { start: '23:00', end: '24:00', activity: '夜间休息', location: '卧室床边', detail: '', with: '' },
        ],
      }, { human: true }, signal())
    }

    const lifetime = new AbortController()
    const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
    cleanups.push(async () => { bridge.dispose() })

    const capturedSystems: string[] = []
    const capturedPrompts: string[] = []
    vi.spyOn(ctx.llm, 'prepareCall').mockImplementation((async () => ({
      config: {},
      stream: async function* (input: { system?: string; messages?: Array<{ content: Array<{ text?: string }> }> }) {
        const promptText = input.messages?.[0]?.content?.[0]?.text ?? ''
        capturedSystems.push(input.system ?? '')
        capturedPrompts.push(promptText)
        const targetDate = promptText.includes('目标日期：2026-11-13') ? '2026-11-13' : '2026-11-14'
        yield {
          type: 'text-delta',
          index: 0,
          text: JSON.stringify({
            title: `${targetDate} 多场景新日程`,
            mood: '明朗',
            dayType: '工作日',
            hint: '换新场景保持新鲜感',
            items: [
              { start: '00:00', end: '08:00', activity: '夜间睡眠', location: '卧室床边', detail: '安稳入睡', with: '' },
              { start: '08:00', end: '12:00', activity: '阳台晨读与拉伸', location: '阳台绿植角', detail: '晒太阳看书', with: '' },
              { start: '12:00', end: '18:00', activity: '整理实验记录', location: '窗边书桌', detail: '逐条核对', with: '' },
              { start: '18:00', end: '23:00', activity: '河畔慢走听歌', location: '河畔小径', detail: '吹吹晚风', with: '' },
              { start: '23:00', end: '24:00', activity: '夜间休息', location: '卧室床边', detail: '准备休息', with: '' },
            ],
          }),
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })) as never)

    // 1. Test kind === 'dayplan' for 2026-11-13 (7-day window: 11-06 .. 11-12)
    await bridge.generateSilently('dayplan', '2026-11-13', signal())
    const dayplanSystem = capturedSystems[0]!
    const dayplanPrompt = capturedPrompts[0]!
    expect(dayplanPrompt).toContain('近期 7 日日程窗口')
    expect(dayplanPrompt).toContain('2026-11-12[用户调整]《周四打磨》')
    expect(dayplanPrompt).toContain('2026-11-11[用户调整]《周三外逛》')
    expect(dayplanPrompt).toContain('2026-11-06[上周同星期][用户调整]《上周五书店日》')
    expect(dayplanPrompt).not.toContain('八天前旧日程')
    expect(dayplanPrompt).toContain('第 8 天贴合度预测')
    expect(dayplanPrompt).toContain('防重复冷却约束')
    expect(dayplanPrompt).toContain('周期习惯豁免')
    expect(dayplanPrompt).toContain('周四咖啡写作')
    expect(dayplanPrompt).toContain('社区旧书店')
    expect(dayplanSystem).not.toContain('在虚拟小屋')
    expect(dayplanPrompt).not.toContain('在虚拟小屋')
    expect(dayplanSystem).toContain('with 字段默认留空 ""')
    expect(dayplanSystem).toContain('严禁编造')
    expect(dayplanSystem).toContain('俏皮度 75')
    expect(dayplanSystem).toContain('喜欢去咖啡馆和旧书店换换脑子')
    expect(dayplanPrompt).toContain('偏爱把复杂问题拆成两三步小实验来验证')
    expect(dayplanPrompt).toContain('模拟身体概览')
    expect(dayplanPrompt).toContain('精力')
    expect(dayplanPrompt).toContain('秋季')
    expect(dayplanPrompt).toContain('晚上记得提醒核对发布清单')

    // 2. Test kind === 'tomorrow' for 2026-11-14 (7-day window shifts to 11-07 .. 11-13)
    await bridge.generateSilently('tomorrow', '2026-11-14', signal())
    const tomorrowSystem = capturedSystems[1]!
    const tomorrowPrompt = capturedPrompts[1]!
    expect(tomorrowSystem).toBe(dayplanSystem)
    expect(tomorrowPrompt).toContain('近期 7 日日程窗口')
    expect(tomorrowPrompt).toContain('2026-11-13《2026-11-13 多场景新日程》')
    expect(tomorrowPrompt).toContain('阳台晨读与拉伸')
    expect(tomorrowPrompt).toContain('2026-11-07[上周同星期][用户调整]《周六漫游》')
    expect(tomorrowPrompt).not.toContain('2026-11-06[上周同星期]')
    expect(tomorrowPrompt).not.toContain('在虚拟小屋')
    expect(tomorrowSystem).toContain('严禁编造')
    expect(tomorrowSystem).toContain('豆光烘焙')
    expect(tomorrowSystem).toContain('严禁使用「出门散步」')
  })

  it('removes virtual-cottage confinement from instruction() and scheduledInstruction() while keeping anti-fabrication boundaries', async () => {
    const root = await makeTempDir('avenlo-gen-instruction-')
    vi.stubEnv('DSH_HOME', root)
    const store = await CompanionStore.open(join(root, 'avenlo-core.sqlite'))
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new IdleAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('schedule-diversity-root'), { provider: 'mock', model: 'mock' })
    const lifetime = new AbortController()
    const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
    cleanups.push(async () => { bridge.dispose() })

    vi.spyOn(agent, 'followup').mockImplementation((message) => { agent.inbox.append('next-turn', message) })
    await bridge.enqueue(agent, 'dayplan', '2026-11-15', signal())
    const manualMsg = agent.inbox.nextTurn.at(-1)!
    const manualText = manualMsg.content.map(p => p.type === 'text' ? p.text : '').join('')
    expect(manualText).not.toContain('在虚拟小屋')
    expect(manualText).toContain('严禁将模拟活动写成和用户一起经历过的事')

    const scheduledTicket = bridge.issueScheduledAuthorization(agent, 'tomorrow', '2026-11-16', { signal: signal() })
    const scheduledText = scheduledTicket.message.content.map(p => p.type === 'text' ? p.text : '').join('')
    expect(scheduledText).not.toContain('在虚拟小屋')
    expect(scheduledText).toContain('严禁编造和用户一起发生的虚构经历')
    scheduledTicket.revoke()
  })
})
