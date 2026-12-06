import { describe, expect, it } from 'vitest'
import { initialBodyState, projectBodyState } from '../src/body-state.ts'
import { lifeReadAnchor, projectBodyForModel, projectLifeForModel, renderTaskContexts, resolveLifeRange } from '../src/context.ts'
import type { LifeReadQuery, TaskContextView } from '../src/context.ts'
import { defaultLifeSettings, defaultSchedule } from '../src/life.ts'
import type { DayPlan, DiaryEntry, LifeOverview, PromiseItem, Review } from '../src/life.ts'

const session = 'session-a'
const today = '2024-03-01'
const capturedAt = '2024-03-01T09:00:00.000Z'

function plan(date: string, source = session): DayPlan {
  return { date, source, title: `日程 ${date}`, mood: '平静', dayType: '日常', hint: '', generatedAt: `${date}T01:00:00Z`, changes: [],
    items: [{ start: '09:00', end: '10:00', activity: '阅读', location: '家', detail: '', with: '' }] }
}

function diary(id: string, date: string, source = session, text = id): DiaryEntry {
  return { id, date, text, moodLabel: '平静', source, createdAt: Number(id.replace(/\D/gu, '')) || 1 }
}

function review(kind: Review['kind'], key: string, source = session): Review {
  return { kind, key, text: `${kind} ${key}`, createdAt: 1, meta: { source } }
}

function promise(id: string, dueAt: number, source = session, conversation = session): PromiseItem {
  return { id, dueAt, source, conversation, text: id, status: 'pending', createdAt: 1, doneAt: 0, remindedAt: 0 }
}

function life(): LifeOverview {
  return { settings: defaultLifeSettings(), diary: [], reviews: [], promises: [],
    schedule: { ...defaultSchedule(), source: 'owner-ui', note: '按时休息' }, today: plan(today), tomorrow: plan('2024-03-02'), history: [] }
}

function body() {
  const state = initialBodyState(0)
  state.config.note = '当前身体说明'
  state.config.alwaysPrompt = '长期表达要求'
  state.config.extraPrompt = '今日额外说明'
  state.daily.extraPromptDate = today
  return projectBodyState(state, '2024-03', today, { hunger: 0.2, thirst: 0.3, sleepiness: 0.4 }, 0)
}

describe('任务上下文的生活范围与投影', () => {
  it.each([
    ['2024-02-29', 'daily', '2024-02-29', '2024-02-29'],
    ['2021-01-01', 'weekly', '2020-12-28', '2021-01-03'],
    ['2024-12-31', 'weekly', '2024-12-30', '2025-01-05'],
    ['2024-02-29', 'monthly', '2024-02-01', '2024-02-29'],
    ['1900-02-28', 'monthly', '1900-02-01', '1900-02-28'],
    ['0001-01-01', 'weekly', '0001-01-01', '0001-01-07'],
    ['9999-12-31', 'weekly', '9999-12-27', '9999-12-31'],
    ['9999-12-31', 'monthly', '9999-12-01', '9999-12-31'],
  ] as const)('范围 %s %s 的边界正确', (date, period, from, to) => {
    expect(resolveLifeRange(date, period)).toEqual({ from, to })
  })

  it('拒绝无效日期和分页，并用范围末日取得包含未来日程的快照', () => {
    expect(() => resolveLifeRange('2023-02-29', 'daily')).toThrow()
    expect(lifeReadAnchor(today, { date: '2024-12-31', period: 'weekly' })).toBe('2025-01-05')
    expect(lifeReadAnchor(today, { date: '9999-12-31' })).toBe('9999-12-30')
    const invalid: LifeReadQuery[] = [{ offset: -1 }, { offset: 1.5 }, { limit: 0 }, { limit: 21 }, { limit: 1.5 },
      { itemOffset: -1, date: today }, { itemOffset: 1.5, date: today }, { itemLimit: 0, date: today },
      { itemLimit: 21, date: today }, { itemOffset: 0 }, { itemLimit: 1, date: today, period: 'weekly' }]
    for (const query of invalid) {
      expect(() => projectLifeForModel(life(), session, today, query)).toThrow()
    }
    for (const field of ['date', 'period', 'offset', 'limit', 'itemOffset', 'itemLimit']) {
      const query = JSON.parse(`{"${field}":null}`) as LifeReadQuery
      expect(() => projectLifeForModel(life(), session, today, query)).toThrow()
    }
  })

  it('没有新查询参数时保留近期排序、原集合上限和当日与次日日程', () => {
    const overview = life()
    overview.diary = Array.from({ length: 7 }, (_, index) => diary(`d${index}`, '2024-03-01'))
    overview.reviews = Array.from({ length: 7 }, (_, index) => review('daily', `2024-02-${String(29 - index).padStart(2, '0')}`))
    overview.promises = Array.from({ length: 12 }, (_, index) => promise(`p${index}`, 0))
    const result = projectLifeForModel(overview, session, today)
    expect(result.diary).toMatchObject({ count: 7, more: true, hasMore: true, nextOffset: 5 })
    expect(result.diary.items.map(row => row.id)).toEqual(['d6', 'd5', 'd4', 'd3', 'd2'])
    expect(result.reviews.items).toHaveLength(5)
    expect(result.promises.items.map(row => row.id)).toEqual(['p11', 'p10', 'p9', 'p8', 'p7', 'p6', 'p5', 'p4', 'p3', 'p2'])
    expect(result.today?.date).toBe(today)
    expect(result.tomorrow?.date).toBe('2024-03-02')
  })

  it('过滤后再计数，只允许同一会话和主人界面的角色记录', () => {
    const overview = life()
    overview.diary = [diary('own', today), diary('ui', today, 'owner-ui'), diary('other', today, 'session-b'),
      diary('unknown', today, ''), diary('sensitive', today, session, '口令：示例文本')]
    overview.promises = [promise('own', 0), promise('ui', 0, 'owner-ui', ''),
      promise('other', 0, 'session-b', 'session-b'), promise('forged', 0, session, 'session-b')]
    overview.history = [plan('2024-02-29', 'session-b')]
    const result = projectLifeForModel(overview, session, today, { date: today, period: 'weekly' })
    expect(result.diary.count).toBe(2)
    expect(result.diary.items.map(row => row.id).sort()).toEqual(['own', 'ui'])
    expect(result.promises.count).toBe(2)
    expect(result.omitted.diary).toBe(1)
    expect(JSON.stringify(result)).not.toContain('示例文本')
    expect(JSON.stringify(result)).not.toContain('session-b')
  })

  it('指定日期默认按日过滤，并从目标日而非快照锚点定位日程', () => {
    const overview = life()
    overview.diary = [diary('before', '2024-02-28'), diary('target', '2024-02-29'), diary('after', '2024-03-01')]
    overview.history = [plan('2024-02-28'), plan('2024-02-29')]
    const result = projectLifeForModel(overview, session, today, { date: '2024-02-29' })
    expect(result.range).toEqual({ from: '2024-02-29', to: '2024-02-29' })
    expect(result.diary.items.map(row => row.id)).toEqual(['target'])
    expect(result.today?.date).toBe('2024-02-29')
    expect(result.tomorrow).toBeNull()
    expect(result.dayplans?.items.map(row => row.date)).toEqual(['2024-02-29'])
  })

  it('近期视图的日程子项截断可通过指定日期读取其余内容', () => {
    const overview = life()
    overview.today!.items = Array.from({ length: 21 }, (_, index) => ({ start: '09:00', end: '10:00', activity: `活动${index}`,
      location: '家', detail: '', with: '' }))
    const recent = projectLifeForModel(overview, session, today)
    expect(recent.today?.items).toMatchObject({ count: 21, hasMore: true, nextOffset: 20 })
    expect(recent.today?.itemsReadMore).toMatchObject({ date: today, itemOffset: 20, via: 'life-date-query' })
    const selected = projectLifeForModel(overview, session, today, { date: today, itemOffset: 20, itemLimit: 1 })
    expect(selected.today?.items).toMatchObject({ count: 21, offset: 20, items: [{ activity: '活动20' }], hasMore: false, nextOffset: null })
  })

  it('作息续页使用公开 offset，并在分页前执行来源和敏感过滤', () => {
    const overview = life()
    overview.schedule.blocks = Array.from({ length: 17 }, (_, index) => ({ start: index, end: index + 1, text: `时段${index}` }))
    const first = projectLifeForModel(overview, session, today, { date: today, offset: 0, limit: 16 })
    expect(first.schedule?.blocks).toMatchObject({ count: 17, offset: 0, limit: 16, nextOffset: 16 })
    const second = projectLifeForModel(overview, session, today, { date: today, offset: 16, limit: 16 })
    expect(second.schedule?.blocks).toMatchObject({ count: 17, offset: 16, items: [{ text: '时段16' }], hasMore: false, nextOffset: null })
    overview.schedule.source = 'session-b'
    expect(projectLifeForModel(overview, session, today, { offset: 16, limit: 1 }).schedule).toBeNull()
    overview.schedule.source = session
    overview.schedule.blocks[16]!.text = '口令：示例文本'
    expect(projectLifeForModel(overview, session, today, { offset: 0, limit: 1 }).schedule).toBeNull()
  })

  it('显式日期返回完整合法说明，并可小页读完大日程', () => {
    const overview = life()
    const hint = '合'.repeat(1999) + '尾'
    overview.today!.hint = hint
    overview.today!.items = Array.from({ length: 80 }, (_, index) => ({ start: '09:00', end: '09:01', activity: `活动${index}`,
      location: '家', detail: '详'.repeat(160), with: '' }))
    const first = projectLifeForModel(overview, session, today, { date: today, itemLimit: 1 })
    expect(first.today?.hint).toBe(hint)
    expect(first.today?.items).toMatchObject({ count: 80, offset: 0, limit: 1, nextOffset: 1, items: [{ activity: '活动0' }] })
    const last = projectLifeForModel(overview, session, today, { date: today, itemOffset: 79, itemLimit: 1 })
    expect(last.today?.items).toMatchObject({ count: 80, offset: 79, items: [{ activity: '活动79' }], hasMore: false })
  })

  it('超过正常日程项数量的旧记录仍可通过同一日期续读尾项', () => {
    const overview = life()
    overview.today!.items = Array.from({ length: 1442 }, (_, index) => ({ start: '09:00', end: '09:01', activity: `历史${index}`,
      location: '', detail: '', with: '' }))
    const selected = projectLifeForModel(overview, session, today, { date: today, itemOffset: 1440, itemLimit: 2 })
    expect(selected.today?.items).toMatchObject({ count: 1442, offset: 1440, hasMore: false,
      items: [{ activity: '历史1440' }, { activity: '历史1441' }] })
  })

  it.each(['dayplan', 'tomorrow'] as const)('%s 自动资料含可见且无敏感内容的近期计划', (kind) => {
    const overview = life()
    overview.today = plan('2024-03-03')
    overview.tomorrow = null
    overview.history = [plan('2024-03-02'), plan('2024-03-01', 'session-b'), plan('2024-02-29'), plan('2024-02-28')]
    overview.history[2]!.hint = '口令：示例文本'
    const query: LifeReadQuery = { date: '2024-03-03', period: 'daily' }
    const normal = projectLifeForModel(overview, session, today, query)
    const result = projectLifeForModel(overview, session, today, query, { generationKind: kind })
    expect(normal).not.toHaveProperty('recentPlans')
    expect(result.recentPlans?.items.map(row => row.date)).toEqual(['2024-03-02', '2024-02-28'])
    expect(JSON.stringify(result.recentPlans)).not.toContain('示例文本')
    expect(JSON.stringify(result.recentPlans)).not.toContain('session-b')
  })

  it.each([
    ['monthly', '2024-03-01', '2024-03'],
    ['weekly', '2021-01-01', '2020-W53'],
  ] as const)('%s 生成优先目标复盘，普通读取保留原排序', (kind, date, key) => {
    const overview = life()
    overview.reviews = [review('daily', date), review(kind, key)]
    const query: LifeReadQuery = { date, period: kind, limit: 1 }
    expect(projectLifeForModel(overview, session, today, query).reviews.items[0]?.kind).toBe('daily')
    const selected = projectLifeForModel(overview, session, today, query, { generationKind: kind })
    expect(selected.reviews).toMatchObject({ count: 2, nextOffset: 1, items: [{ kind, key }] })
  })

  it('月覆盖按已授权安全日期去重，独立于记录分页并报告缺失日期', () => {
    const overview = life()
    overview.diary = Array.from({ length: 21 }, (_, index) => diary(`d${index}`, today))
    overview.diary.push(diary('other', '2024-03-02', 'session-b'), diary('secret', '2024-03-03', session, '口令：示例文本'))
    overview.reviews = [review('daily', today), review('daily', '2024-03-03', 'session-b')]
    const selected = projectLifeForModel(overview, session, today, { date: today, period: 'monthly', limit: 1 })
    expect(selected.diary).toMatchObject({ count: 21, nextOffset: 1 })
    expect(selected.coverage?.diary).toMatchObject({ coveredCount: 1, coveredDates: ['2024-03-01'], missingCount: 30 })
    expect(selected.coverage?.diary?.missingDates).toContain('2024-03-31')
    expect(selected.coverage?.dailyReviews).toMatchObject({ coveredCount: 1, coveredDates: ['2024-03-01'], missingCount: 30 })
    expect(selected.coverage?.dayplans).toMatchObject({ coveredCount: 2, coveredDates: ['2024-03-01', '2024-03-02'], missingCount: 29 })
    overview.settings.diaryEnabled = false
    expect(projectLifeForModel(overview, session, today, { date: today, period: 'monthly' }).coverage?.diary).toBeNull()
  })

  it('标明近期复盘正文截断，并允许按其日期读取完整正文', () => {
    const overview = life()
    overview.reviews = [{ ...review('daily', today), text: '长'.repeat(500) }]
    const recent = projectLifeForModel(overview, session, today)
    expect(recent.reviews.items[0]?.text).toContain('[truncated]')
    const selected = projectLifeForModel(overview, session, today, { date: today })
    expect(selected.reviews.items[0]?.text).toBe('长'.repeat(500))
  })

  it('按目标 ISO 周筛选复盘、日程及有日期的承诺，再分页', () => {
    const overview = life()
    overview.diary = [diary('d1', '2020-12-27'), diary('d2', '2020-12-28'), diary('d3', '2021-01-01'), diary('d4', '2021-01-03')]
    overview.reviews = [review('weekly', '2020-W53'), review('daily', '2021-01-02'), review('weekly', '2021-W01')]
    overview.history = [plan('2020-12-28'), plan('2020-12-31'), plan('2021-01-01'), plan('2021-01-04')]
    overview.today = plan('2021-01-03')
    overview.tomorrow = plan('2021-01-04')
    overview.promises = [promise('in', new Date(2021, 0, 1, 12).getTime()), promise('out', new Date(2021, 0, 4, 12).getTime()), promise('undated', 0)]
    const result = projectLifeForModel(overview, session, today, { date: '2021-01-01', period: 'weekly', offset: 1, limit: 1 })
    expect(result.range).toEqual({ from: '2020-12-28', to: '2021-01-03' })
    expect(result.diary).toMatchObject({ count: 3, offset: 1, limit: 1, hasMore: true, nextOffset: 2 })
    expect(result.diary.items.map(row => row.id)).toEqual(['d3'])
    expect(result.reviews.count).toBe(2)
    expect(result.dayplans?.count).toBe(4)
    expect(result.today?.date).toBe('2021-01-01')
    expect(result.tomorrow).toBeNull()
    expect(result.promises.count).toBe(2)
    const schedule = projectLifeForModel(overview, session, today, { date: '2021-01-01', period: 'weekly' }, { generationKind: 'schedule' })
    expect(schedule).not.toHaveProperty('recentPlans')
  })

  it('缺省日期的周期查询使用真实当前日，超出末页不伪造更多数据', () => {
    const overview = life()
    overview.diary = [diary('leap', '2024-02-29'), diary('march', '2024-03-01')]
    const result = projectLifeForModel(overview, session, today, { period: 'monthly', offset: 4, limit: 1 })
    expect(result.range).toEqual({ from: '2024-03-01', to: '2024-03-31' })
    expect(result.diary).toMatchObject({ count: 1, items: [], hasMore: false, nextOffset: null })
  })

  it('主人关闭类别后不暴露其中的条目数量或内容', () => {
    const overview = life()
    overview.diary = [diary('hidden', today)]
    overview.settings.diaryEnabled = false
    overview.settings.dayplanEnabled = false
    const result = projectLifeForModel(overview, session, today, { date: today })
    expect(result.diary).toMatchObject({ count: 0, items: [] })
    expect(result.dayplans).toMatchObject({ count: 0, items: [] })
    expect(result.today).toBeNull()
    expect(JSON.stringify(result)).not.toContain('hidden')
  })
})

describe('任务上下文的身体说明和总预算', () => {
  it('保留身体采集日、配置说明和已有指标，不把任务目标日伪装为身体时点', () => {
    const value = projectBodyForModel(body(), capturedAt)
    expect(value).toMatchObject({ capturedAt, day: today, enabled: true,
      config: { note: '当前身体说明', alwaysPrompt: '长期表达要求', extraPrompt: '今日额外说明' },
      physical: { hunger: 0.2, thirst: 0.3, sleepiness: 0.4 } })
    if (!value.enabled) throw new Error('expected enabled body projection')
    expect(value.state.length).toBeGreaterThan(0)
    expect(value.neurotransmitters.length).toBeGreaterThan(0)
    const stale = initialBodyState(0)
    stale.config.extraPrompt = '昨日说明'
    stale.daily.extraPromptDate = '2024-02-29'
    const projected = projectBodyState(stale, '2024-03', today, { hunger: 0, thirst: 0, sleepiness: 0 }, 0)
    const state = projectBodyForModel(projected, capturedAt)
    if (!state.enabled) throw new Error('expected enabled body projection')
    expect(state.config.extraPrompt).toBe('')
  })

  it('对身体说明执行联合敏感检查并标明省略', () => {
    const value = body()
    value.config.note = '口令：示例文本'
    const projected = projectBodyForModel(value, capturedAt)
    if (!projected.enabled) throw new Error('expected enabled body projection')
    expect(projected.config.note).toBe('')
    expect(projected.config.alwaysPrompt).toBe('长期表达要求')
    expect(projected.omitted).toMatchObject({ count: 1, note: true, alwaysPrompt: false, extraPrompt: false })
    expect(JSON.stringify(projected)).not.toContain('示例文本')
  })

  it('拒绝跨说明字段拼接的敏感内容，并过滤历史身体症状文本', () => {
    const value = body()
    value.config.note = '口令：'
    value.config.alwaysPrompt = '示例文本'
    const split = projectBodyForModel(value, capturedAt)
    if (!split.enabled) throw new Error('expected enabled body projection')
    expect(split.config.note).toBe('')
    expect(split.config.alwaysPrompt).toBe('')
    expect(JSON.stringify(split)).not.toContain('示例文本')
    const other = body()
    other.symptoms = ['疲倦', '口令：示例文本']
    const projected = projectBodyForModel(other, capturedAt)
    if (!projected.enabled) throw new Error('expected enabled body projection')
    expect(projected.symptoms).toEqual(['疲倦'])
    expect(projected.omitted.symptoms).toBe(1)
  })

  it('多任务 JSON 的中文和元数据均计入总预算，保留任务描述并标明后续读取位置', () => {
    const overview = life()
    overview.diary = Array.from({ length: 20 }, (_, index) => diary(`d${index}`, '2024-03-01', session, '内容'.repeat(1000)))
    const commonBody = projectBodyForModel(body(), capturedAt)
    const selected = projectLifeForModel(overview, session, today, { date: today, limit: 20 })
    const views: TaskContextView[] = [
      { request: { requestId: 'request-1', purpose: 'generation', kind: 'diary', date: today, authorization: 'available' }, capturedAt, body: commonBody, life: selected },
      { request: { requestId: 'request-2', purpose: 'style-trial' }, capturedAt, body: commonBody },
    ]
    const rendered = renderTaskContexts(views)
    const result = JSON.parse(rendered) as {
      truncated: boolean
      bodies: object[]
      tasks: {
        request: { requestId: string }
        life?: { diary: { hasMore: boolean; nextOffset: number | null } }
      }[]
    }
    expect(Buffer.byteLength(rendered, 'utf8')).toBeLessThanOrEqual(24 * 1024)
    expect(result.truncated).toBe(true)
    expect(result.tasks.map(task => task.request.requestId)).toEqual(['request-1', 'request-2'])
    expect(result.bodies).toHaveLength(1)
    expect(rendered).toContain('当前身体说明')
    expect(result.tasks[0]?.life?.diary.hasMore).toBe(true)
    expect(result.tasks[0]?.life?.diary.nextOffset).not.toBeNull()
    expect(renderTaskContexts(views)).toBe(rendered)
  })

  it('预算不足时交替保留多个任务的生活记录', () => {
    const overview = life()
    overview.diary = Array.from({ length: 20 }, (_, index) => diary(`d${index}`, today, session, '内容'.repeat(1000)))
    const commonBody = projectBodyForModel(body(), capturedAt)
    const selected = projectLifeForModel(overview, session, today, { date: today, limit: 20 })
    const views: TaskContextView[] = [
      { request: { requestId: 'a', purpose: 'generation', kind: 'diary', date: today, authorization: 'available' }, capturedAt, body: commonBody, life: selected },
      { request: { requestId: 'b', purpose: 'generation', kind: 'daily', date: today, authorization: 'consumed' }, capturedAt, body: commonBody, life: selected },
    ]
    const rendered = renderTaskContexts(views)
    const result = JSON.parse(rendered) as {
      tasks: { life: { diary: { items: object[]; hasMore: boolean; nextOffset: number | null } } }[]
    }
    expect(Buffer.byteLength(rendered, 'utf8')).toBeLessThanOrEqual(24 * 1024)
    expect(result.tasks[0]!.life.diary.items.length).toBeGreaterThan(0)
    expect(result.tasks[1]!.life.diary.items.length).toBeGreaterThan(0)
    expect(result.tasks[0]!.life.diary.hasMore).toBe(true)
    expect(result.tasks[1]!.life.diary.nextOffset).not.toBeNull()
  })

  it('单条记录大于剩余预算时保留它的原偏移，避免截出不完整 JSON', () => {
    const overview = life()
    overview.diary = [diary('oversized', today, session, '文'.repeat(2000))]
    const view: TaskContextView = { request: { requestId: 'single', purpose: 'generation', kind: 'diary', date: today, authorization: 'expired' },
      capturedAt, body: projectBodyForModel(body(), capturedAt), life: projectLifeForModel(overview, session, today, { date: today }) }
    const rendered = renderTaskContexts([view], 6 * 1024)
    const result = JSON.parse(rendered) as { tasks: { life: { diary: { items: object[]; hasMore: boolean; nextOffset: number } } }[] }
    expect(Buffer.byteLength(rendered, 'utf8')).toBeLessThanOrEqual(6 * 1024)
    expect(result.tasks[0]!.life.diary).toMatchObject({ items: [], hasMore: true, nextOffset: 0 })
    expect(rendered).toContain('当前身体说明')
  })

  it('多任务骨架超过预算后仍回填可容纳的生活资料', () => {
    const overview = life()
    overview.diary = [diary('kept', today, session, '可见记录')]
    const commonBody = projectBodyForModel(body(), capturedAt)
    const selected = projectLifeForModel(overview, session, today, { date: today })
    const views: TaskContextView[] = Array.from({ length: 32 }, (_, index) => ({
      request: { requestId: `task-${index}`, purpose: 'generation', kind: 'diary', date: today, authorization: 'available' },
      capturedAt, body: commonBody, life: selected,
    }))
    const rendered = renderTaskContexts(views)
    const result = JSON.parse(rendered) as { tasks: { request: { authorization: string }; life?: { diary?: { items: object[] } } }[] }
    expect(Buffer.byteLength(rendered, 'utf8')).toBeLessThanOrEqual(24 * 1024)
    expect(result.tasks).toHaveLength(32)
    expect(result.tasks.every(task => task.request.authorization === 'available')).toBe(true)
    expect(result.tasks.some(task => (task.life?.diary?.items.length ?? 0) > 0)).toBe(true)
    expect(rendered).toContain('当前身体说明')
    expect(rendered).toContain('长期表达要求')
    expect(rendered).toContain('今日额外说明')
  })

  it('预算无法容纳不可裁剪的任务身份时明确失败，恰好容纳时不超出', () => {
    const view: TaskContextView = { request: { requestId: '单个任务', purpose: 'style-trial' }, capturedAt, body: projectBodyForModel(body(), capturedAt) }
    const rendered = renderTaskContexts([view])
    const bytes = Buffer.byteLength(rendered, 'utf8')
    expect(renderTaskContexts([view], bytes)).toBe(rendered)
    expect(() => renderTaskContexts([view], 2)).toThrow(/budget/u)
  })
})
