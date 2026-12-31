import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { computeAmbientNow } from '../src/ambient.ts'
import { HomeBodyStore } from '../src/body-store.ts'
import { closeAllCompanionCoreDbs, openCompanionCoreDb } from '../src/core-db-client.ts'
import { CompanionGenerationBridge } from '../src/generation.ts'
import { builtinDayPlan, builtinLifeSource, defaultLifeSettings, defaultSchedule, type DayPlan, type DiaryEntry, type LifeOverview } from '../src/life.ts'
import { classifyActivityDomain, extractPlanWakeSleepHours, forecastDaySchedule } from '../src/schedule-forecast.ts'
import { evaluateDayPlanQuality, formatForecastPromptBlock } from '../src/schedule-quality.ts'
import { CompanionStore } from '../src/store.ts'
import { attachDesktopRhythmTracker, UserRhythmStore } from '../src/user-rhythm-store.ts'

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
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  closeAllCompanionCoreDbs()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

async function makeTempDir(prefix = 'avenlo-forecast-'): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeAllCompanionCoreDbs()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + prefix)) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true })
  })
  return root
}

function readRhythmRows(dir: string): { day: string; weekday: number; hours_json: string }[] {
  const db = openCompanionCoreDb(join(dir, 'avenlo-core.sqlite'))
  try {
    return db.withRead((_db, prepare) => (
      prepare('SELECT day, weekday, hours_json FROM companion_rhythm_days ORDER BY day ASC').all() as {
        day: string
        weekday: number
        hours_json: string
      }[]
    ), [])
  } finally {
    db.close()
  }
}

function makePlan(
  date: string,
  title: string,
  items: DayPlan['items'],
  options: { source?: string; mood?: string } = {},
): DayPlan {
  return {
    date,
    title,
    mood: options.mood ?? '平静',
    dayType: '工作日',
    hint: '',
    generatedAt: `${date}T00:00:00.000Z`,
    changes: [],
    source: options.source ?? 'autonomous',
    items,
  }
}

describe('7-day -> Day-8 schedule forecast engine', () => {
  it('learns wake/sleep rhythm, D-7 same-weekday anchor, owner-ui weighting, and D2A deficit/satiation balance', () => {
    const heavyFocusPlans: DayPlan[] = [
      // D-7 (2026-11-06 Fri, edited by owner-ui with 09:00 wake & bookstore habit)
      makePlan('2026-11-06', '上周五书店松弛日', [
        { start: '00:00', end: '09:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
        { start: '09:00', end: '12:00', activity: '周五书店采风阅读', location: '社区旧书店', detail: '翻冷门杂学', with: '' },
        { start: '12:00', end: '14:00', activity: '午饭小憩', location: '厨房操作台', detail: '', with: '' },
        { start: '14:00', end: '18:00', activity: '深度原型重构', location: '窗边书桌', detail: '写代码', with: '' },
        { start: '18:00', end: '23:30', activity: '整理复盘代码', location: '窗边书桌', detail: '测试', with: '' },
        { start: '23:30', end: '24:00', activity: '夜间休息', location: '卧室床边', detail: '', with: '' },
      ], { source: 'owner-ui', mood: '惬意' }),
      // D-6 .. D-1: 6 consecutive days of heavy indoor focus with 09:00 wake
      ...(['2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12'] as const).map(day =>
        makePlan(day, `${day} 高强度编码日`, [
          { start: '00:00', end: '09:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
          { start: '09:00', end: '12:00', activity: '深度代码排查', location: '窗边书桌', detail: '专注推进项目', with: '' },
          { start: '12:00', end: '14:00', activity: '午饭小憩', location: '厨房操作台', detail: '', with: '' },
          { start: '14:00', end: '19:00', activity: '继续调试架构', location: '窗边书桌', detail: '写测试', with: '' },
          { start: '19:00', end: '23:30', activity: '晚上精修文档', location: '窗边书桌', detail: '复盘', with: '' },
          { start: '23:30', end: '24:00', activity: '夜间休息', location: '卧室床边', detail: '', with: '' },
        ], { source: day === '2026-11-12' ? 'owner-ui' : 'autonomous' }),
      ),
    ]
    const diaries: DiaryEntry[] = [
      { id: 'd1', date: '2026-11-06', text: '在旧书店逛得很惬意开心', moodLabel: '惬意', source: 'autonomous', createdAt: 1 },
      { id: 'd2', date: '2026-11-11', text: '连着赶进度有点累', moodLabel: '疲惫', source: 'autonomous', createdAt: 2 },
      { id: 'd3', date: '2026-11-12', text: '今天依然很耗神有点累', moodLabel: '困倦', source: 'autonomous', createdAt: 3 },
    ]

    // Target = Day 8 (2026-11-13 Fri)
    const forecast = forecastDaySchedule({
      targetDate: '2026-11-13',
      schedule: defaultSchedule(),
      recentPlans: heavyFocusPlans,
      recentDiaries: diaries,
      promises: [
        { id: 'p1', text: '提醒核对周末出行清单', dueAt: 0, status: 'pending', source: 'owner-ui', conversation: '', createdAt: 1, doneAt: 0, remindedAt: 0 },
      ],
    })

    expect(forecast.sampleDays).toBe(7)
    expect(forecast.confidence).toBe(1)
    expect(forecast.predictedWakeHour).toBeGreaterThanOrEqual(9)
    expect(forecast.predictedSleepHour).toBeGreaterThanOrEqual(23)
    expect(forecast.lowEnergyDay).toBe(true)
    expect(forecast.sameWeekdayAnchor).toMatchObject({
      date: '2026-11-06',
      title: '上周五书店松弛日',
      weightedByOwnerEdit: true,
    })
    expect(forecast.exemptWeeklyHabits).toContain('周五书店采风阅读')
    expect(forecast.positiveLocations).toContain('社区旧书店')
    expect(forecast.saturatedDomains).toContain('focus')
    expect(forecast.deficitDomains).toContain('outdoor')
    expect(forecast.deficitDomains).toContain('relax')
    expect(forecast.cooledActivities).toContain('深度代码排查')
    expect(forecast.cooledLocations).toContain('窗边书桌')
    expect(forecast.continuingThreads.some(line => line.includes('提醒核对周末出行清单'))).toBe(true)
    expect(forecast.rationale).toContain('参考近 7 天')

    const block = formatForecastPromptBlock(forecast, heavyFocusPlans)
    expect(block).toContain('[上周同星期][用户调整]')
    expect(block).toContain('第 8 天贴合度预测')
    expect(block).toContain('需求赤字补位')
    expect(block).toContain('周期习惯豁免')
  })

  it('degrades smoothly on cold start (0 prior days) and classifies domains accurately', () => {
    const forecast = forecastDaySchedule({
      targetDate: '2026-11-13',
      schedule: defaultSchedule(),
      recentPlans: [],
    })
    expect(forecast.sampleDays).toBe(0)
    expect(forecast.confidence).toBe(0)
    expect(forecast.sameWeekdayAnchor).toBeNull()
    expect(forecast.predictedWakeClock).toBe('08:00')
    expect(forecast.predictedSleepClock).toBe('23:00')
    expect(forecast.rationale).toContain('周五')

    expect(classifyActivityDomain('傍晚河畔散步', '', '河畔小径')).toBe('outdoor')
    expect(classifyActivityDomain('创意手作小玩具', '', '创意工作台')).toBe('create')
    expect(classifyActivityDomain('旧书店阅读笔记', '', '社区旧书店')).toBe('read')
    expect(classifyActivityDomain('深度代码重构', '', '窗边书桌')).toBe('focus')
    expect(classifyActivityDomain('听黑胶放松发呆', '', '客厅沙发角')).toBe('relax')
    expect(classifyActivityDomain('夜间睡眠', '', '卧室床边')).toBe('rest')
  })

  it('evolves builtinDayPlan and computeAmbientNow using 7-day forecast without breaking invariants', async () => {
    const dir = await makeTempDir('avenlo-forecast-fallback-')
    const bodyStore = await HomeBodyStore.open(dir)
    const now = new Date(2026, 10, 13, 15, 0, 0).getTime()
    const baseBody = bodyStore.overview('2026-11', '2026-11-13', { hunger: 0.2, thirst: 0.2, sleepiness: 0.2 }, defaultSchedule(), now)

    const priorPlans = (['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12'] as const).map(day =>
      makePlan(day, `${day} 连轴专注`, [
        { start: '00:00', end: '09:30', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
        { start: '09:30', end: '12:00', activity: '深度架构编写', location: '窗边书桌', detail: '', with: '' },
        { start: '12:00', end: '14:00', activity: '简餐午休', location: '厨房操作台', detail: '', with: '' },
        { start: '14:00', end: '22:30', activity: '持续代码精修', location: '窗边书桌', detail: '', with: '' },
        { start: '22:30', end: '24:00', activity: '夜间休息', location: '卧室床边', detail: '', with: '' },
      ], { source: 'owner-ui' }),
    )
    const forecast = forecastDaySchedule({
      targetDate: '2026-11-13',
      schedule: defaultSchedule(),
      recentPlans: priorPlans,
    })

    const evolved = builtinDayPlan('2026-11-13', now, { forecast })
    expect(evolved.items[0]).toMatchObject({ start: '00:00', end: '09:30', activity: '夜间睡眠' })
    expect(evolved.hint).toBe(forecast.rationale)
    const afternoon = evolved.items.find(item => item.start === '14:00')
    expect(afternoon?.activity).toMatch(/漫步|放空|手作|翻阅/u)
    expect(evolved.items.some(item => item.location === '窗边书桌')).toBe(false)

    const overview: LifeOverview = {
      settings: defaultLifeSettings(),
      diary: [],
      reviews: [],
      promises: [],
      schedule: { ...defaultSchedule(), source: builtinLifeSource },
      today: null,
      tomorrow: null,
      history: priorPlans,
    }
    const first = computeAmbientNow(overview, baseBody, now)
    const sameSlotLater = computeAmbientNow(overview, baseBody, now + 10 * 60_000)
    expect(first).toEqual(sameSlotLater)
    expect(first.timeline.some(slot => slot.kind === 'routine' && slot.location !== '窗边书桌')).toBe(true)
  })
})

describe('dayplan quality gate with max-1 feedback-guided retry', () => {
  it('rejects a repetitive clone on attempt 1, sends diagnostic retry feedback once, and commits the higher-scoring attempt 2', async () => {
    const root = await makeTempDir('avenlo-retry-gate-')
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

    // Seed 3 prior days so repetition check has real recent history
    for (const day of ['2026-11-10', '2026-11-11', '2026-11-12'] as const) {
      await store.applyLife({
        kind: 'dayplan',
        date: day,
        title: `${day} 固定日程`,
        mood: '平静',
        items: [
          { start: '00:00', end: '08:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
          { start: '08:00', end: '12:00', activity: '整理代码仓库笔记', location: '窗边书桌', detail: '', with: '' },
          { start: '12:00', end: '14:00', activity: '午餐与午休', location: '厨房操作台', detail: '', with: '' },
          { start: '14:00', end: '18:00', activity: '调试接口性能测试', location: '窗边书桌', detail: '', with: '' },
          { start: '18:00', end: '22:00', activity: '复盘架构草图', location: '窗边书桌', detail: '', with: '' },
          { start: '22:00', end: '24:00', activity: '夜间休息', location: '卧室床边', detail: '', with: '' },
        ],
      }, { human: true }, signal())
    }

    const lifetime = new AbortController()
    const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
    cleanups.push(async () => { bridge.dispose() })

    const seenPrompts: string[] = []
    let callCount = 0
    vi.spyOn(ctx.llm, 'prepareCall').mockImplementation((async () => ({
      config: {},
      stream: async function* (input: { messages?: Array<{ content: Array<{ text?: string }> }> }) {
        const promptText = input.messages?.[0]?.content?.[0]?.text ?? ''
        seenPrompts.push(promptText)
        const idx = callCount++
        if (idx === 0) {
          // Attempt 1: repetitive clone confined to 1 location
          yield {
            type: 'text-delta',
            index: 0,
            text: JSON.stringify({
              title: '复读机的一天',
              mood: '平静',
              dayType: '工作日',
              hint: '随状态和约定自然更新',
              items: [
                { start: '00:00', end: '08:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
                { start: '08:00', end: '12:00', activity: '整理代码仓库笔记', location: '窗边书桌', detail: '', with: '' },
                { start: '12:00', end: '14:00', activity: '调试接口性能测试', location: '窗边书桌', detail: '', with: '' },
                { start: '14:00', end: '18:00', activity: '复盘架构草图', location: '窗边书桌', detail: '', with: '' },
                { start: '18:00', end: '22:00', activity: '继续整理代码笔记', location: '窗边书桌', detail: '', with: '' },
                { start: '22:00', end: '24:00', activity: '夜间休息', location: '卧室床边', detail: '', with: '' },
              ],
            }),
          }
        } else {
          // Attempt 2: diverse & balanced plan responding to feedback (empty hint should fall back to forecast rationale)
          yield {
            type: 'text-delta',
            index: 0,
            text: JSON.stringify({
              title: '换景舒缓周五',
              mood: '明朗',
              dayType: '工作日',
              hint: '',
              items: [
                { start: '00:00', end: '08:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
                { start: '08:00', end: '09:00', activity: '阳台温热早餐', location: '阳台绿植角', detail: '', with: '' },
                { start: '09:00', end: '12:00', activity: '书店翻阅设计画册', location: '社区旧书店', detail: '', with: '' },
                { start: '12:00', end: '14:00', activity: '简餐小憩', location: '街角简餐铺', detail: '', with: '' },
                { start: '14:00', end: '17:30', activity: '咖啡馆随手画草图', location: '街角咖啡馆', detail: '', with: '' },
                { start: '17:30', end: '20:00', activity: '林荫散步与晚饭', location: '林荫步道', detail: '', with: '' },
                { start: '20:00', end: '22:30', activity: '黑胶听歌放松', location: '客厅沙发角', detail: '', with: '' },
                { start: '22:30', end: '24:00', activity: '夜间休息', location: '卧室床边', detail: '', with: '' },
              ],
            }),
          }
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })) as never)

    await bridge.generateSilently('dayplan', '2026-11-13', signal())
    expect(callCount).toBe(2)
    expect(seenPrompts[1]).toContain('【质检打回 · 请重写一次】')
    const saved = store.lifeOverview('2026-11-13').today
    expect(saved?.title).toBe('换景舒缓周五')
    expect(saved?.hint).toContain('参考近 3 天')

    // Verify hard cap = max 1 retry even if attempt 2 still fails quality gate
    callCount = 0
    vi.spyOn(ctx.llm, 'prepareCall').mockImplementation((async () => ({
      config: {},
      stream: async function* () {
        callCount += 1
        yield {
          type: 'text-delta',
          index: 0,
          text: JSON.stringify({
            title: `仍是复读版-${callCount}`,
            mood: '平静',
            dayType: '周末',
            hint: '',
            items: [
              { start: '00:00', end: '08:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
              { start: '08:00', end: '12:00', activity: '整理代码仓库笔记', location: '窗边书桌', detail: '', with: '' },
              { start: '12:00', end: '14:00', activity: '调试接口性能测试', location: '窗边书桌', detail: '', with: '' },
              { start: '14:00', end: '18:00', activity: '复盘架构草图', location: '窗边书桌', detail: '', with: '' },
              { start: '18:00', end: '22:00', activity: '继续复盘架构草图', location: '窗边书桌', detail: '', with: '' },
              { start: '22:00', end: '24:00', activity: '夜间休息', location: '卧室床边', detail: '', with: '' },
            ],
          }),
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })) as never)

    await bridge.generateSilently('tomorrow', '2026-11-14', signal())
    expect(callCount).toBe(2)
  })

  it('exempts D-7 weekly habits from repetition penalty in evaluateDayPlanQuality', () => {
    const prior = [
      makePlan('2026-11-06', '上周五书店日', [
        { start: '00:00', end: '08:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
        { start: '08:00', end: '12:00', activity: '书店清晨慢读', location: '社区旧书店', detail: '', with: '' },
        { start: '12:00', end: '22:00', activity: '公园散步采风', location: '社区公园', detail: '', with: '' },
        { start: '22:00', end: '24:00', activity: '夜间休息', location: '卧室床边', detail: '', with: '' },
      ]),
      makePlan('2026-11-12', '昨天', [
        { start: '00:00', end: '08:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
        { start: '08:00', end: '12:00', activity: '书店清晨慢读', location: '社区旧书店', detail: '', with: '' },
        { start: '12:00', end: '16:00', activity: '写代码调试', location: '窗边书桌', detail: '', with: '' },
        { start: '16:00', end: '22:00', activity: '听歌整理', location: '客厅沙发角', detail: '', with: '' },
        { start: '22:00', end: '24:00', activity: '夜间休息', location: '卧室床边', detail: '', with: '' },
      ]),
    ]
    const forecast = forecastDaySchedule({
      targetDate: '2026-11-13',
      schedule: defaultSchedule(),
      recentPlans: prior,
    })
    const assessment = evaluateDayPlanQuality({
      title: '延续周五书店习惯的新一天',
      items: [
        { start: '00:00', end: '08:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
        { start: '08:00', end: '11:00', activity: '书店清晨慢读', location: '社区旧书店', detail: '换一本新绘本', with: '' },
        { start: '11:00', end: '15:00', activity: '咖啡馆画草图', location: '街角咖啡馆', detail: '', with: '' },
        { start: '15:00', end: '19:00', activity: '河畔慢跑吹风', location: '河畔小径', detail: '', with: '' },
        { start: '19:00', end: '22:30', activity: '厨房炖汤放松', location: '厨房操作台', detail: '', with: '' },
        { start: '22:30', end: '24:00', activity: '夜间休息', location: '卧室床边', detail: '', with: '' },
      ],
    }, forecast, prior)
    expect(assessment.passed).toBe(true)
    expect(assessment.repeatedPairCount).toBe(0)
  })
})

describe('privacy-first 7-day L0 UserRhythmStore', () => {
  it('stores only 4 coarse buckets, rejects blind/paused/disabled samples, prunes >7 days, and respects silence', async () => {
    const dir = await makeTempDir('avenlo-rhythm-store-')
    const fixedNow = () => new Date(2026, 10, 12, 9, 0).getTime()
    const store = await UserRhythmStore.open(dir, { now: fixedNow })

    // Rejected samples: disabled, paused, blind, dnd, meeting
    expect(store.recordPulseSample({ enabled: false, paused: false, category: 'coding' }, Date.UTC(2026, 10, 10, 10, 0))).toBe(false)
    expect(store.recordPulseSample({ enabled: true, paused: true, category: 'coding' }, Date.UTC(2026, 10, 10, 10, 1))).toBe(false)
    expect(store.recordPulseSample({ enabled: true, paused: false, category: 'blind' }, Date.UTC(2026, 10, 10, 10, 2))).toBe(false)
    expect(store.recordPulseSample({ enabled: true, paused: false, category: 'dnd' }, Date.UTC(2026, 10, 10, 10, 3))).toBe(false)
    expect(store.recordPulseSample({ enabled: true, paused: false, category: 'meeting' }, Date.UTC(2026, 10, 10, 10, 4))).toBe(false)

    // Old sample (> 7 days before 2026-11-12) should be pruned once newer day arrives
    expect(store.recordPulseSample({ enabled: true, paused: false, category: 'coding', processTag: 'SECRET_APP_NAME' }, new Date(2026, 10, 1, 10, 0).getTime())).toBe(true)

    // Seed 3 recent weekdays (Mon/Tue/Wed) with focus at 10-11 and relax at 21
    for (const dayNum of [9, 10, 11]) {
      for (let tick = 0; tick < 3; tick++) {
        expect(store.recordPulseSample(
          { enabled: true, paused: false, category: 'coding', processTag: 'vscode-secret-project' },
          new Date(2026, 10, dayNum, 10, tick * 2).getTime(),
        )).toBe(true)
        expect(store.recordPulseSample(
          { enabled: true, paused: false, category: 'docs' },
          new Date(2026, 10, dayNum, 11, tick * 2).getTime(),
        )).toBe(true)
        expect(store.recordPulseSample(
          { enabled: true, paused: false, category: 'video' },
          new Date(2026, 10, dayNum, 21, tick * 2).getTime(),
        )).toBe(true)
      }
    }

    await store.flush()
    const rows = readRhythmRows(dir)
    const rawSerialized = JSON.stringify(rows)
    // Privacy invariant: zero app/process/title leakage, zero raw category names like 'video' or 'coding', zero json files
    expect(rawSerialized).not.toContain('SECRET_APP_NAME')
    expect(rawSerialized).not.toContain('vscode')
    expect(rawSerialized).not.toContain('coding')
    expect(rawSerialized).not.toContain('video')
    expect(rawSerialized).not.toContain('2026-11-01')
    expect((await readdir(dir)).filter(name => name.endsWith('.json'))).toEqual([])

    const reopened = await UserRhythmStore.open(dir, { now: fixedNow })
    const summary = reopened.summarizeForTarget('2026-11-12')
    expect(summary).toBeDefined()
    expect(summary?.sampleDays).toBe(3)
    expect(summary?.peakFocusHours).toEqual([10, 11])
    expect(summary?.peakRelaxHours).toEqual([21])
    expect(summary?.pacingHint).toContain('10:00–12:00')
    expect(summary?.pacingHint).toContain('21:00–22:00')

    // Tracker stops recording under silence or panic-silent
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    let pulseListener: ((snap: unknown) => void) | undefined
    const provideFn: unknown = Reflect.get(ctx, 'provide')
    if (typeof provideFn === 'function') {
      Reflect.apply(provideFn, ctx, ['avenloDesktopPulse', {
        current: () => ({ enabled: false, paused: true, category: 'blind' }),
        subscribe: (fn: (snap: unknown) => void) => {
          pulseListener = fn
          return () => { pulseListener = undefined }
        },
      }])
    }
    let silent = true
    const lifetime = new AbortController()
    const stop = attachDesktopRhythmTracker(ctx, reopened, () => silent, lifetime.signal)
    const recordSpy = vi.spyOn(reopened, 'recordPulseSample')
    pulseListener?.({ enabled: true, paused: false, category: 'coding', sampledAt: new Date(2026, 10, 12, 10, 0).getTime() })
    expect(recordSpy).not.toHaveBeenCalled()

    silent = false
    pulseListener?.({ enabled: true, paused: false, category: 'coding', sampledAt: new Date(2026, 10, 12, 10, 5).getTime() })
    expect(recordSpy).toHaveBeenCalledTimes(1)

    ctx.emit('avenlo/panic-silent', true)
    pulseListener?.({ enabled: true, paused: false, category: 'coding', sampledAt: new Date(2026, 10, 12, 10, 10).getTime() })
    expect(recordSpy).toHaveBeenCalledTimes(1)

    stop()
    await reopened.dispose()
    await store.dispose()
  })

  it('tracks 00:00–04:00 night-owl activity, throttles burst duplicates, and recovers cleanly from corrupt SQLite hours_json', async () => {
    const dir = await makeTempDir('avenlo-rhythm-nightowl-')
    const db = openCompanionCoreDb(join(dir, 'avenlo-core.sqlite'))
    try {
      db.withImmediateTx((_db, prepare) => {
        prepare('INSERT INTO companion_rhythm_days (day, weekday, hours_json, updated_at) VALUES (?, ?, ?, ?)').run(
          '2026-11-11', 3, '{not-valid-json', Date.now(),
        )
      })
    } finally {
      db.close()
    }
    const errors: unknown[] = []
    const fixedNow = () => new Date(2026, 10, 12, 9, 0).getTime()
    const store = await UserRhythmStore.open(dir, { now: fixedNow, onError: (err) => { errors.push(err) } })
    expect(errors.length).toBe(1)

    for (const dayNum of [10, 11]) {
      for (let tick = 0; tick < 3; tick += 1) {
        const base = new Date(2026, 10, dayNum, 1, tick * 2).getTime()
        expect(store.recordPulseSample({ enabled: true, paused: false, category: 'coding' }, base)).toBe(true)
        // Out-of-order / burst duplicate within 15s must be throttled
        expect(store.recordPulseSample({ enabled: true, paused: false, category: 'coding' }, base - 5_000)).toBe(false)
        expect(store.recordPulseSample({ enabled: true, paused: false, category: 'coding' }, new Date(2026, 10, dayNum, 2, tick * 2).getTime())).toBe(true)
        expect(store.recordPulseSample({ enabled: true, paused: false, category: 'video' }, new Date(2026, 10, dayNum, 3, tick * 2).getTime())).toBe(true)
      }
    }
    const summary = store.summarizeForTarget('2026-11-12')
    expect(summary).toBeDefined()
    expect(summary?.activeStartHour).toBe(1)
    expect(summary?.peakFocusHours).toEqual([1, 2])
    await store.dispose()
  })
})

describe('audit regression hardening (midnight sleep, credential/session guard, degenerate retry & timeout fallback)', () => {
  it('preserves midnight-crossing sleepHour=1 in forecast, quality drift, and ambient interval clipping', async () => {
    const dir = await makeTempDir('avenlo-midnight-sleep-')
    const bodyStore = await HomeBodyStore.open(dir)
    const nightOwlSchedule = {
      ...defaultSchedule(),
      wakeHour: 9,
      sleepHour: 1,
      blocks: [
        { start: 0, end: 1, text: '深夜阅读' },
        { start: 9, end: 18, text: '白天专注' },
        { start: 18, end: 24, text: '晚间放松' },
      ],
      source: builtinLifeSource,
    }
    const priorPlans = (['2026-11-10', '2026-11-11', '2026-11-12'] as const).map(day =>
      makePlan(day, `${day} 夜猫作息`, [
        { start: '00:00', end: '01:00', activity: '深夜阅读', location: '客厅沙发角', detail: '', with: '' },
        { start: '01:00', end: '09:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
        { start: '09:00', end: '13:00', activity: '上午专注', location: '窗边书桌', detail: '', with: '' },
        { start: '13:00', end: '18:00', activity: '午后散步', location: '林荫步道', detail: '', with: '' },
        { start: '18:00', end: '24:00', activity: '晚间听歌', location: '阳台绿植角', detail: '', with: '' },
      ]),
    )
    const forecast = forecastDaySchedule({
      targetDate: '2026-11-13',
      schedule: nightOwlSchedule,
      recentPlans: priorPlans,
    })
    expect(forecast.predictedWakeHour).toBe(9)
    expect(forecast.predictedSleepHour).toBe(1)
    expect(forecast.predictedSleepClock).toBe('01:00')

    const quality = evaluateDayPlanQuality({
      title: '延续夜猫节奏',
      items: [
        { start: '00:00', end: '01:00', activity: '深夜听电台', location: '客厅沙发角', detail: '', with: '' },
        { start: '01:00', end: '09:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
        { start: '09:00', end: '12:00', activity: '书店翻阅画册', location: '社区旧书店', detail: '', with: '' },
        { start: '12:00', end: '15:00', activity: '咖啡馆画草图', location: '街角咖啡馆', detail: '', with: '' },
        { start: '15:00', end: '20:00', activity: '河畔慢走吹风', location: '河畔小径', detail: '', with: '' },
        { start: '20:00', end: '24:00', activity: '厨房炖汤放松', location: '厨房操作台', detail: '', with: '' },
      ],
    }, forecast, priorPlans)
    expect(quality.sleepDriftHours).toBe(0)
    expect(quality.passed).toBe(true)

    const now3am = new Date(2026, 10, 13, 3, 0, 0).getTime()
    const body = bodyStore.overview('2026-11', '2026-11-13', { hunger: 0.2, thirst: 0.2, sleepiness: 0.2 }, nightOwlSchedule, now3am)
    const ambient = computeAmbientNow({
      diary: [],
      promises: [],
      schedule: nightOwlSchedule,
      today: null,
      tomorrow: null,
      history: priorPlans,
    }, body, now3am)
    expect(ambient.timeline.some(slot => slot.start === '01:00' && slot.end === '09:00' && slot.kind === 'rest')).toBe(true)
    expect(ambient.resting).toBe('sleep')
  })

  it('penalizes degenerate 1–2 segment plans and falls back to valid Attempt 1 when retry fails', async () => {
    const root = await makeTempDir('avenlo-retry-fallback-')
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

    for (const day of ['2026-11-11', '2026-11-12'] as const) {
      await store.applyLife({
        kind: 'dayplan',
        date: day,
        title: `${day} 原计划`,
        mood: '平静',
        items: [
          { start: '00:00', end: '08:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
          { start: '08:00', end: '12:00', activity: '整理代码笔记', location: '窗边书桌', detail: '', with: '' },
          { start: '12:00', end: '18:00', activity: '调试接口性能', location: '窗边书桌', detail: '', with: '' },
          { start: '18:00', end: '22:00', activity: '复盘架构草图', location: '窗边书桌', detail: '', with: '' },
          { start: '22:00', end: '24:00', activity: '夜间休息', location: '卧室床边', detail: '', with: '' },
        ],
      }, { human: true }, signal())
    }
    // Inject a cross-session private diary & secret-like memory digest entry; both must be filtered out
    await store.applyLife({
      kind: 'diary',
      date: '2026-11-12',
      text: '某私有会话记录',
      moodLabel: '平静',
    }, { human: false, sessionId: 'other-private-session' }, signal())
    if (typeof provideFn === 'function') {
      Reflect.apply(provideFn, ctx, ['avenloMemoryDigest', {
        getPetDigest: () => [
          { summary: '安全记忆：最近喜欢喝乌龙茶' },
          { summary: 'API_KEY=sk-1234567890abcdefghijklmnop123456' },
        ],
      }])
    }

    const lifetime = new AbortController()
    const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
    cleanups.push(async () => { bridge.dispose() })

    let calls = 0
    let firstPrompt = ''
    vi.spyOn(ctx.llm, 'prepareCall').mockImplementation((async () => ({
      config: {},
      stream: async function* (input: { messages?: Array<{ content: Array<{ text?: string }> }> }) {
        calls += 1
        if (calls === 1) {
          firstPrompt = input.messages?.[0]?.content?.[0]?.text ?? ''
          yield {
            type: 'text-delta',
            index: 0,
            text: JSON.stringify({
              title: '可回退首版日程',
              mood: '平静',
              dayType: '工作日',
              hint: '',
              items: [
                { start: '00:00', end: '08:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
                { start: '08:00', end: '12:00', activity: '整理代码笔记', location: '窗边书桌', detail: '', with: '' },
                { start: '12:00', end: '18:00', activity: '调试接口性能', location: '窗边书桌', detail: '', with: '' },
                { start: '18:00', end: '22:00', activity: '复盘架构草图', location: '窗边书桌', detail: '', with: '' },
                { start: '22:00', end: '24:00', activity: '夜间休息', location: '卧室床边', detail: '', with: '' },
              ],
            }),
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        // Attempt 2 fails/aborts via timeout — valid Attempt 1 must still be committed!
        throw new Error('simulated retry timeout')
      },
    })) as never)

    await bridge.generateSilently('dayplan', '2026-11-13', signal())
    expect(calls).toBe(2)
    expect(firstPrompt).toContain('安全记忆：最近喜欢喝乌龙茶')
    expect(firstPrompt).not.toContain('sk-1234567890')
    expect(firstPrompt).not.toContain('某私有会话记录')
    expect(store.lifeOverview('2026-11-13').today?.title).toBe('可回退首版日程')

    const forecast = forecastDaySchedule({
      targetDate: '2026-11-13',
      schedule: defaultSchedule(),
      recentPlans: store.lifeOverview('2026-11-13').history,
    })
    const degenerate = evaluateDayPlanQuality({
      title: '退化单段',
      items: [
        { start: '00:00', end: '08:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
        { start: '08:00', end: '23:00', activity: '随便摸鱼', location: '阳台绿植角', detail: '', with: '' },
        { start: '23:00', end: '24:00', activity: '夜间休息', location: '卧室床边', detail: '', with: '' },
      ],
    }, forecast, store.lifeOverview('2026-11-13').history)
    expect(degenerate.passed).toBe(false)
    expect(degenerate.score).toBeLessThan(80)
  })

  it('closes P1 audit blockers: preferredAgent privacy isolation, awake 熬夜, panic->unmute rhythm recovery, and zero-sleep quality gate', async () => {
    // A4: 熬夜 is awake focus, NOT sleep!
    expect(classifyActivityDomain('熬夜写代码', '修补线上 bug', '窗边书桌')).toBe('focus')
    const midnightWindDown = extractPlanWakeSleepHours({
      items: [
        { start: '00:00', end: '08:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
        { start: '08:00', end: '23:00', activity: '处理主线项目', location: '窗边书桌', detail: '', with: '' },
        { start: '23:00', end: '24:00', activity: '睡前放松', location: '客厅窗边', detail: '', with: '' },
      ],
    })
    expect(midnightWindDown.wakeHour).toBe(8)
    expect(midnightWindDown.sleepExtendedHour).toBe(24)

    // Zero-sleep plan must fail quality gate when sampleDays >= 2.
    const dir = await makeTempDir('avenlo-p1-audit-')
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    for (const day of ['2026-11-11', '2026-11-12']) {
      await store.applyLife({
        kind: 'dayplan',
        date: day,
        title: `${day} 常规`,
        mood: '平静',
        items: [
          { start: '00:00', end: '08:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
          { start: '08:00', end: '22:00', activity: '推进开发任务', location: '窗边书桌', detail: '', with: '' },
          { start: '22:00', end: '24:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
        ],
      }, { human: true }, signal())
    }
    const baseForecast = forecastDaySchedule({
      targetDate: '2026-11-13',
      schedule: defaultSchedule(),
      recentPlans: store.lifeOverview('2026-11-13').history,
    })
    const zeroSleep = evaluateDayPlanQuality({
      title: '无睡眠计划',
      items: [
        { start: '00:00', end: '08:00', activity: '刷文档', location: '窗边书桌', detail: '', with: '' },
        { start: '08:00', end: '16:00', activity: '逛书店', location: '巷口书店', detail: '', with: '' },
        { start: '16:00', end: '24:00', activity: '河边听歌', location: '河畔步道', detail: '', with: '' },
      ],
    }, baseForecast, store.lifeOverview('2026-11-13').history)
    expect(zeroSleep.passed).toBe(false)
    expect(zeroSleep.issues.some(issue => issue.includes('夜间睡眠'))).toBe(true)

    // A1: preferredAgent must NOT leak its private session diary/promise into global autonomous companion-role generation.
    await store.applyLife({
      kind: 'diary',
      date: '2026-11-12',
      text: '绝密私有会话日记内容',
      moodLabel: '秘密',
    }, { human: false, sessionId: 'idle-preferred-session' }, signal())
    await store.applyLife({
      kind: 'promise',
      text: '仅限私聊会话的秘密约定',
      dueAt: 0,
    }, { human: false, sessionId: 'idle-preferred-session' }, signal())

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    let capturedPrompt = ''
    class CapturePlanAdapter extends LlmAdapter {
      override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
        const firstMsg = request.messages[0]
        if (firstMsg !== undefined && Array.isArray(firstMsg.content)) {
          capturedPrompt = firstMsg.content
            .map((block: unknown) => (
              typeof block === 'object' && block !== null && 'type' in block && block.type === 'text' && 'text' in block && typeof block.text === 'string'
                ? block.text
                : ''
            ))
            .join('\n')
        }
        yield {
          type: 'text-delta',
          index: 0,
          text: JSON.stringify({
            title: '全局共享日程',
            mood: '轻快',
            dayType: '工作日',
            hint: '模型自拟提示',
            items: [
              { start: '00:00', end: '08:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
              { start: '08:00', end: '11:30', activity: '去巷口书店翻画册', location: '巷口书店', detail: '', with: '' },
              { start: '11:30', end: '15:00', activity: '手工做书签', location: '客厅地毯', detail: '', with: '' },
              { start: '15:00', end: '19:00', activity: '河畔慢走吹风', location: '河畔步道', detail: '', with: '' },
              { start: '19:00', end: '22:00', activity: '泡茶听唱片', location: '阳台角落', detail: '', with: '' },
              { start: '22:00', end: '24:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
            ],
          }),
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['mock'], new CapturePlanAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const preferredAgent = await loop.create(SessionId('idle-preferred-session'), { provider: 'mock', model: 'mock' })
    const lifetime = new AbortController()
    const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
    cleanups.push(async () => { bridge.dispose() })

    await bridge.generateSilently('dayplan', '2026-11-13', signal(), { preferredAgent })
    expect(capturedPrompt.length).toBeGreaterThan(0)
    expect(capturedPrompt).not.toContain('绝密私有会话日记内容')
    expect(capturedPrompt).not.toContain('仅限私聊会话的秘密约定')

    // A3: panicSilence -> setSilent(false) must resume UserRhythmStore sampling, and invalid timestamps are ignored.
    const rhythm = await UserRhythmStore.open(dir)
    let pulseListener: ((snap: unknown) => void) | undefined
    ctx.reflect.provide('avenloDesktopPulse', {
      current: () => null,
      subscribe: (fn: (snap: unknown) => void) => {
        pulseListener = fn
        return () => { pulseListener = undefined }
      },
    })
    let silent = false
    const detach = attachDesktopRhythmTracker(ctx, rhythm, () => silent, lifetime.signal)
    cleanups.push(async () => { detach(); await rhythm.dispose() })

    const baseTs = new Date(2026, 10, 12, 10, 0).getTime()
    ctx.emit('avenlo/panic-silent', true)
    pulseListener?.({ enabled: true, paused: false, category: 'coding', sampledAt: baseTs })
    await rhythm.flush()
    expect(readRhythmRows(dir)).toEqual([])

    silent = false
    ctx.emit('avenlo/silent-changed', false)
    pulseListener?.({ enabled: true, paused: false, category: 'coding', sampledAt: baseTs + 60_000 })
    // Out-of-window (>7d old) & invalid timestamps must be rejected without throwing.
    expect(rhythm.recordPulseSample({ enabled: true, paused: false, category: 'coding', sampledAt: -100 })).toBe(false)
    expect(rhythm.recordPulseSample({ enabled: true, paused: false, category: 'coding', sampledAt: 9e15 })).toBe(false)
    expect(rhythm.recordPulseSample({ enabled: true, paused: false, category: 'coding', sampledAt: baseTs - 10 * 86_400_000 })).toBe(false)
    await rhythm.flush()
    const persistedRow = readRhythmRows(dir).find(row => row.day === '2026-11-12')
    const persistedHours = JSON.parse(persistedRow?.hours_json ?? '{}') as Record<string, { focus?: number }>
    expect(persistedHours['10']?.focus).toBe(1)

    // P2: ambientNow for session-a hides foreign-session today plan and still falls back to visible 7-day history.
    await store.applyLife({
      kind: 'dayplan',
      date: '2026-11-14',
      title: '他人私有今日计划',
      mood: '平静',
      items: [
        { start: '00:00', end: '24:00', activity: '私有行程', location: '私密房间', detail: '', with: '' },
      ],
    }, { human: false, sessionId: 'foreign-session' }, signal())
    const ambientForSessionA = store.ambientNow('session-a', new Date(2026, 10, 14, 10, 0).getTime())
    expect(ambientForSessionA.activity).not.toBe('私有行程')
    expect(ambientForSessionA.timeline.some(slot => slot.title === '私有行程')).toBe(false)
    expect(ambientForSessionA.timeline.length).toBeGreaterThan(0)
  })
})
