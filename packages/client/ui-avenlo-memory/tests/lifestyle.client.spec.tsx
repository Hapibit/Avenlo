// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { BodyAction, BodyOverview, BodyUpdate, CompanionAmbientNow, LifeCommand, LifeOverview } from '@deepseek-ai/dsh-avenlo-companion/types'
import { CompanionLifestyle } from '../src/client/CompanionLifestyle.tsx'
import { LifestylePanels, type LifestylePanelsProps } from '../src/client/LifestylePanels.tsx'
import { localDay, physicalVitalTone, stressTone } from '../src/client/lifestyle-helpers.ts'
import { lifeEn, lifeZh } from '../src/client/lifestyle-locales.ts'
import { companionDiaryZh } from '../src/client/companion-diary-locales.ts'
import { zh, type MemoryKey } from '../src/client/locales.ts'
import type { CompanionBodyActionOutcome } from '../src/client/types.ts'

afterEach(cleanup)

it('highlights current emotions by meaning while preserving their labels and order', () => {
  const props = fixture('body')
  const labels = ['幸福', '平静', '安心', '未分类']
  const view = render(<LifestylePanels {...props} body={{ ...body, emotionCandidates: labels }} />)
  const current = screen.getByRole('region', { name: lifeZh.lifeBodyCardTitle })
  const tags = labels.map(label => within(current).getByText(label))
  expect(tags.map(tag => tag.dataset.tone)).toEqual(['warning', 'info', 'success', 'neutral'])
  expect(tags[0]!.parentElement?.textContent).toBe(labels.join(''))
  view.rerender(<LifestylePanels {...props} body={{ ...body, emotionCandidates: [' Calm ', 'SAFE', 'happiness'] }} />)
  expect(within(current).getByText('Calm').dataset.tone).toBe('info')
  expect(within(current).getByText('SAFE').dataset.tone).toBe('success')
  expect(within(current).getByText('happiness').dataset.tone).toBe('warning')

  view.rerender(
    <LifestylePanels
      {...props}
      body={{ ...body, moodLabel: '平静', emotionCandidates: ['困倦', '平静', '安心', '累坏'] }}
    />,
  )
  const calmTag = within(current).getByText('平静')
  expect(calmTag.parentElement?.textContent).toBe('平静困倦安心')
  expect(within(calmTag.parentElement!).getByText('困倦').dataset.tone).toBe('warning')
  expect(within(current).queryByText('累坏')).toBeNull()
})

it('shows core body state immediately and collapses neurotransmitters and prompt notes with AnimatedDisclosure', () => {
  const props = fixture('body')
  const view = render(<LifestylePanels {...props} />)
  expect(screen.getByRole('region', { name: lifeZh.lifeBodyCardTitle })).toBeTruthy()
  expect(screen.getByRole('meter', { name: lifeZh.lifeEnergy }).getAttribute('aria-valuenow')).toBe('65')
  expect(screen.getByRole('meter', { name: lifeZh.lifeHunger }).getAttribute('aria-valuenow')).toBe('25')
  expect(screen.getByRole('meter', { name: lifeZh.lifeSleepiness }).getAttribute('aria-valuenow')).toBe('80')
  expect(view.container.querySelector('details')).toBeNull()

  const metricsTrigger = screen.getByRole('button', { name: new RegExp(lifeZh.lifeViewMetrics) })
  const notesTrigger = screen.getByRole('button', { name: new RegExp(lifeZh.lifeMoreNotes) })
  const cycleTrigger = screen.getByRole('button', { name: /生理周期设定/ })
  expect(metricsTrigger.getAttribute('aria-expanded')).toBe('false')
  expect(notesTrigger.getAttribute('aria-expanded')).toBe('false')
  expect(cycleTrigger.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('meter', { name: '多巴胺' })).toBeNull()
  expect(screen.queryByRole('textbox', { name: lifeZh.lifeAlwaysPrompt })).toBeNull()

  fireEvent.click(metricsTrigger)
  expect(metricsTrigger.getAttribute('aria-expanded')).toBe('true')
  expect(screen.getByText('多巴胺')).toBeTruthy()
  expect(screen.getByRole('meter', { name: '多巴胺' }).getAttribute('aria-valuenow')).toBe('40')
  expect(screen.getByText('雌激素')).toBeTruthy()
  expect(screen.getByRole('meter', { name: '雌激素' }).getAttribute('aria-valuenow')).toBe('70')

  fireEvent.click(notesTrigger)
  expect(notesTrigger.getAttribute('aria-expanded')).toBe('true')
  expect(screen.getByRole('textbox', { name: lifeZh.lifeAlwaysPrompt })).toBeTruthy()
  fireEvent.click(cycleTrigger)
  expect(cycleTrigger.getAttribute('aria-expanded')).toBe('true')
  expect(screen.getByText('预测（虚线）')).toBeTruthy()
  expect(view.container.textContent).not.toMatch(/她|主人|大肥鱼|状态注入|派生量/u)
})

it('offers animated optional cycle setup without inventing a cycle or requiring it for normal body controls', async () => {
  const props = fixture('body')
  const noCycle: BodyOverview = { ...body, config: { ...body.config, cycleStart: '' }, phase: null,
    forecast: null, hormones: null, calendar: body.calendar.map(cell => ({ ...cell, day: null, phase: null, predicted: false })) }
  const view = render(<LifestylePanels {...props} body={noCycle} />)
  expect(view.container.querySelector('details')).toBeNull()
  const trigger = screen.getByRole('button', { name: /生理周期设定/ })
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(screen.getByRole('button', { name: new RegExp(lifeZh.lifeBodyActions) }))
  expect(screen.getByRole('button', { name: '哄一哄' })).toHaveProperty('disabled', false)
  fireEvent.click(trigger)
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  expect(screen.getByLabelText('上次经期第一天')).toHaveProperty('value', '')
  fireEvent.change(screen.getByLabelText('上次经期第一天'), { target: { value: '2026-11-01' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存身体设置' })) })
  expect(props.onBody).toHaveBeenCalledWith({ cycleStart: '2026-11-01' }, expect.any(AbortSignal))
})

it('keeps animated cycle setup disclosure open across a month replacement', () => {
  const props = fixture('body')
  const noCycle: BodyOverview = { ...body, config: { ...body.config, cycleStart: '' }, phase: null, forecast: null, hormones: null }
  const view = render(<LifestylePanels {...props} body={noCycle} />)
  const trigger = screen.getByRole('button', { name: /生理周期设定/ })
  fireEvent.click(trigger)
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  view.rerender(<LifestylePanels {...props} loading ready={false} body={undefined} />)
  view.rerender(<LifestylePanels {...props} body={{ ...noCycle, month: '2026-10' }} />)
  expect(screen.getByRole('button', { name: /生理周期设定/ }).getAttribute('aria-expanded')).toBe('true')
})

it.each(['body', 'life', 'schedule'] as const)('omits all generation controls and Session prompts when no generator is supplied: %s', (tab) => {
  const { onGenerate: _onGenerate, ...props } = fixture(tab)
  render(<LifestylePanels {...props} canGenerate={false} />)
  expect(screen.queryByRole('button', { name: lifeZh.lifeGenerateDiary })).toBeNull()
  expect(screen.queryByRole('button', { name: lifeZh.lifeThink })).toBeNull()
  expect(screen.queryAllByText(lifeZh.lifeChooseSession)).toHaveLength(0)
})

const life: LifeOverview = {
  settings: { moodEnabled: true, diaryEnabled: true, diaryHour: 22, reviewEnabled: true, reviewWeeklyDay: 1,
    reviewMonthlyDay: 1, promiseEnabled: true, scheduleEnabled: true, scheduleEvolveHours: 24, dayplanEnabled: true, dayplanHour: 22 },
  diary: [{ id: 'diary-1', date: '2026-11-12', text: '今天一起画图', moodLabel: '轻松', source: 'manual', createdAt: 1 }],
  reviews: [{ kind: 'daily', key: '2026-11-12', text: '慢慢来', createdAt: 1, meta: {} }],
  promises: [{ id: 'p-1', text: '下次一起看图', dueAt: 0, status: 'pending', source: 'manual', conversation: '', createdAt: 1, doneAt: 0, remindedAt: 0 }],
  schedule: { wakeHour: 9, sleepHour: 1, note: '昨天睡晚了', blocks: [], evolvedAt: 0, updatedAt: 0 },
  today: { date: '2026-11-13', title: '画图的一天', mood: '平静', dayType: '日常', hint: '', generatedAt: '', changes: [],
    items: [{ start: '09:00', end: '10:00', activity: '整理草图', location: '书桌', detail: '选出一张', with: '' }] },
  tomorrow: null,
  history: [{ date: '2026-11-12', title: '昨天的计划', mood: '', dayType: '日常', hint: '', generatedAt: '', changes: [], items: [] }],
}

const body: BodyOverview = {
  simulated: true,
  config: { enabled: true, cycleStart: '2026-11-01', cycleDays: 28, periodDays: 5, jitter: 0, intimacy: 60, note: '', extraPrompt: '', alwaysPrompt: '' },
  day: '2026-11-13', month: '2026-11', phase: 'follicular', calendar: [{ date: '2026-11-13', day: 13, phase: 'follicular', predicted: false },
    { date: '2026-11-29', day: 1, phase: 'period', predicted: true }],
  hormones: { day: 13, cycleDays: 28, ovulationAt: 14, estrogen: 70, progesterone: 20, lh: 30 },
  forecast: { cycleDay: 13, cycleDays: 28, baseCycleDays: 28, jitter: 0, daysToNext: 16, nextStart: '2026-11-29', nextStartEarly: '2026-11-28', nextStartLate: '2026-11-30', avgPeriodDays: 5 },
  neurotransmitters: [{ key: 'dopamine', label: '多巴胺', value: 40 }], derived: [{ key: 'energy', label: '能量', value: 65 }], emotionCandidates: [], state: [],
  physical: { hunger: .75, thirst: .4, sleepiness: .2, glucose: .8, coreTemp: 36.6, sleeping: false, sleepMode: 'awake' },
  symptoms: ['疲惫'], flow: 1, pain: 2, dream: true,
}

function fixture(tab: 'body' | 'life' | 'schedule') {
  const onLife = vi.fn(async (_command: LifeCommand, _signal: AbortSignal) => {})
  const onBody = vi.fn(async (_patch: BodyUpdate, _signal: AbortSignal) => {})
  const onBodyAction = vi.fn(async (_action: BodyAction, _signal: AbortSignal) => {})
  const onGenerate = vi.fn(async (_kind: 'diary' | 'daily' | 'weekly' | 'monthly' | 'dayplan' | 'tomorrow' | 'schedule', _date: string, _signal: AbortSignal) => {})
  const onRefresh = vi.fn(), onMonthChange = vi.fn()
  const readDayPlan = vi.fn(async (date: string) => [life.today, life.tomorrow, ...life.history].find(item => item?.date === date) ?? null)
  return { tab, life, body, loading: false, t: (key: keyof typeof lifeZh) => lifeZh[key], ready: true,
    canGenerate: true, readDayPlan, onLife, onBody, onBodyAction, onGenerate, onRefresh, onMonthChange }
}

it('shows simulated physiology and the selected cycle month; edits and actions reach the existing owner', async () => {
  const props = fixture('body')
  const view = render(<LifestylePanels {...props} />)
  expect(screen.queryByText(/以下是搭子的模拟状态/)).toBeNull()
  expect(screen.queryByText(/按模拟周期曲线估算/)).toBeNull()
  expect(screen.queryByText(/可选：用于模拟生理节律/)).toBeNull()
  expect(screen.queryByText(/调整搭子对你的亲近程度/)).toBeNull()
  expect(screen.getByRole('meter', { name: lifeZh.lifeHunger }).getAttribute('aria-valuenow')).toBe('25')
  fireEvent.click(screen.getByRole('button', { name: new RegExp(lifeZh.lifeViewMetrics) }))
  expect(screen.getByRole('meter', { name: '多巴胺' }).getAttribute('aria-valuenow')).toBe('40')
  expect(screen.getByText('36.6°C')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: /生理周期设定/ }))
  expect(screen.getByText('预测（虚线）')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '上一月' }))
  expect(props.onMonthChange).toHaveBeenCalledWith('2026-10')
  fireEvent.click(screen.getByRole('button', { name: '下一月' }))
  expect(props.onMonthChange).toHaveBeenCalledWith('2026-12')
  fireEvent.change(screen.getByRole('spinbutton', { name: '周期天数' }), { target: { value: '30' } })
  fireEvent.change(screen.getByRole('textbox', { name: '今天的额外状态' }), { target: { value: '模拟疲惫' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存身体设置' })) })
  expect(props.onBody).toHaveBeenCalledWith(expect.objectContaining({ cycleDays: 30, note: '模拟疲惫' }), expect.any(AbortSignal))
  fireEvent.click(screen.getByRole('button', { name: new RegExp(lifeZh.lifeBodyActions) }))
  for (const [name, action] of [['哄一哄', 'comfort'], ['惹一惹', 'annoy'], ['平静一下', 'calm'], ['重新感觉一次', 'reroll']] as const) {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name })) })
    expect(props.onBodyAction).toHaveBeenLastCalledWith(action, expect.any(AbortSignal))
  }
  const voidFeedback = view.container.querySelector('[data-body-feedback="void"]')
  expect(voidFeedback?.getAttribute('aria-live')).toBe('polite')
  expect(voidFeedback?.textContent).toContain(lifeZh.lifeSaved)
})

it('renders inline CompanionBodyActionOutcome feedback below BodyPane actions and degrades cleanly on void', async () => {
  const outcome: CompanionBodyActionOutcome = {
    action: 'comfort',
    moodLabelBefore: '烦躁',
    moodLabelAfter: '安心',
    deltas: [
      { key: 'oxytocin', label: '催产素', delta: 12 },
      { key: 'cortisol', label: '皮质醇', delta: -8 },
    ],
    intimacyDelta: 5,
    saturated: true,
    reactionLine: '靠过来轻轻蹭了蹭袖口，呼吸慢慢稳下来。',
  }
  const onBodyAction = vi.fn<NonNullable<LifestylePanelsProps['onBodyAction']>>()
    .mockResolvedValueOnce(outcome)
    .mockResolvedValueOnce(undefined)
  const props = { ...fixture('body'), onBodyAction }
  const view = render(<LifestylePanels {...props} />)

  fireEvent.click(screen.getByRole('button', { name: new RegExp(lifeZh.lifeBodyActions) }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: lifeZh.lifeComfort })) })
  const outcomeBar = view.container.querySelector('[data-body-feedback="comfort"]')
  expect(outcomeBar?.getAttribute('aria-live')).toBe('polite')
  expect(outcomeBar?.textContent).toContain('烦躁 → 安心')
  expect(outcomeBar?.textContent).toContain('靠过来轻轻蹭了蹭袖口')
  expect(outcomeBar?.textContent).toContain('催产素 +12')
  expect(outcomeBar?.textContent).toContain('皮质醇 -8')
  expect(outcomeBar?.textContent).toContain(`${lifeZh.lifeIntimacy} +5`)
  expect(outcomeBar?.textContent).toContain(lifeZh.lifeBodyActionSaturated)

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: lifeZh.lifeCalm })) })
  const voidBar = view.container.querySelector('[data-body-feedback="void"]')
  expect(voidBar?.getAttribute('aria-live')).toBe('polite')
  expect(voidBar?.textContent).toContain(lifeZh.lifeCalm)
  expect(voidBar?.textContent).toContain(lifeZh.lifeSaved)
})

it('shows a single diary without empty review headings, date pickers or persistent search', () => {
  render(<LifestylePanels {...fixture('life')} life={{ ...life, reviews: [] }} />)
  const journal = within(screen.getByRole('region', { name: lifeZh.lifeDiaryReview }))
  expect(journal.getByRole('heading', { name: lifeZh.lifeDiaryReview, level: 2 })).toBeTruthy()
  expect(journal.getByText('2026年11月12日').closest('header')?.textContent).toContain('轻松')
  expect(journal.getByText('今天一起画图')).toBeTruthy()
  expect(journal.queryByText(lifeZh.lifeReviewEmpty)).toBeNull()
  expect(journal.queryByText(lifeZh.lifeRecentReviews)).toBeNull()
  expect(journal.queryByLabelText(lifeZh.lifeDate)).toBeNull()
  expect(journal.queryByRole('searchbox')).toBeNull()
  const toggleSearch = () => fireEvent.click(journal.getByRole('button', { name: companionDiaryZh.diaryFilterLabel }))
  toggleSearch()
  expect(journal.getByRole('searchbox')).toBe(document.activeElement)
  fireEvent.change(journal.getByRole('searchbox'), { target: { value: '无结果' } })
  expect(journal.getByText(companionDiaryZh.diaryFilterEmpty)).toBeTruthy()
  toggleSearch()
  expect(journal.getByText('今天一起画图')).toBeTruthy()
  fireEvent.click(journal.getByRole('button', { name: lifeZh.lifeOpenWriter }))
  expect(journal.getByLabelText(lifeZh.lifeDate)).toBeTruthy()
  fireEvent.click(journal.getByRole('button', { name: lifeZh.lifeManualDiary }))
  expect(journal.getByRole('textbox', { name: lifeZh.lifeDiaryText })).toBe(document.activeElement)
  expect(journal.getByRole('button', { name: lifeZh.lifeEntryActions })).toHaveProperty('disabled', true)
})

it.each([
  ['diary', lifeZh.lifeEntryActions, lifeZh.lifeRemoveDiary, '今天一起画图'],
  ['review', lifeZh.lifeReviewActions, lifeZh.lifeRemoveReview, '慢慢来'],
] as const)('requires explicit confirmation to remove a %s from its entry menu', async (kind, label, remove, text) => {
  const removeLifeHistory = vi.fn(async () => {})
  render(<LifestylePanels {...fixture('life')} removeLifeHistory={removeLifeHistory} />)
  fireEvent.click(screen.getByRole('button', { name: label }))
  fireEvent.click(screen.getByRole('menuitem', { name: remove }))
  const dialog = within(screen.getByRole('dialog', { name: remove }))
  expect(dialog.getByText(text)).toBeTruthy()
  expect(removeLifeHistory).not.toHaveBeenCalled()
  await act(async () => { fireEvent.click(dialog.getByRole('button', { name: lifeZh.lifeConfirmRemove })) })
  expect(removeLifeHistory.mock.calls).toMatchObject([[{ kind, entry: { text } }, expect.any(AbortSignal)]])
})

it('edits a dated diary and review, manages a promise with confirmation, and preserves failed drafts', async () => {
  const props = fixture('life')
  render(<LifestylePanels {...props} />)
  expect(screen.getByText('今天一起画图')).toBeTruthy()
  expect(screen.getByText('慢慢来')).toBeTruthy()
  fireEvent.click(within(screen.getByRole('region', { name: '日记 · 复盘' })).getByRole('button', { name: lifeZh.lifeEntryActions }))
  fireEvent.click(screen.getByRole('menuitem', { name: '编辑日记' }))
  fireEvent.change(screen.getByRole('textbox', { name: '日记内容' }), { target: { value: '改过的日记' } })
  props.onLife.mockRejectedValueOnce(new Error('磁盘不可写'))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存日记' })) })
  expect(screen.getByRole('alert').textContent).toContain('磁盘不可写')
  expect(screen.getByRole('textbox', { name: '日记内容' })).toHaveProperty('value', '改过的日记')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存日记' })) })
  expect(props.onLife).toHaveBeenLastCalledWith({ kind: 'diary-edit', id: 'diary-1', expectedText: '今天一起画图', expectedDate: '2026-11-12', expectedMoodLabel: '轻松', date: '2026-11-12', text: '改过的日记', moodLabel: '轻松' }, expect.any(AbortSignal))
  fireEvent.click(screen.getByRole('button', { name: lifeZh.lifeReviewActions }))
  fireEvent.click(screen.getByRole('menuitem', { name: '编辑复盘' }))
  fireEvent.change(screen.getByRole('textbox', { name: '复盘内容' }), { target: { value: '整理得更清楚了' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存复盘' })) })
  expect(props.onLife).toHaveBeenLastCalledWith({ kind: 'review', period: 'daily', date: '2026-11-12', text: '整理得更清楚了' }, expect.any(AbortSignal))
  const promise = screen.getByRole('region', { name: '承诺' })
  expect(promise.querySelector('[data-promise-group="pending"]')).toBeTruthy()
  await act(async () => { fireEvent.click(within(promise).getByRole('button', { name: '做到' })) })
  expect(props.onLife).toHaveBeenLastCalledWith({ kind: 'promise-status', id: 'p-1', status: 'done' }, expect.any(AbortSignal))
  fireEvent.click(within(promise).getByRole('button', { name: '删除' }))
  expect(screen.getByRole('dialog', { name: '删除这条承诺？' })).toBeTruthy()
  expect(props.onLife).not.toHaveBeenCalledWith({ kind: 'promise-remove', id: 'p-1' }, expect.anything())
  await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认删除' })) })
  expect(props.onLife).toHaveBeenLastCalledWith({ kind: 'promise-remove', id: 'p-1' }, expect.any(AbortSignal))
})

it('partitions pending and settled promises in LifePane and lets owner undo completed or missed promises', async () => {
  const props = fixture('life')
  render(
    <LifestylePanels
      {...props}
      life={{
        ...life,
        promises: [
          { id: 'p-open', text: '周五一起看书', dueAt: 0, status: 'pending', source: 'manual', conversation: '', createdAt: 1, doneAt: 0, remindedAt: 0 },
          { id: 'p-done', text: '昨晚复盘笔记', dueAt: 0, status: 'done', source: 'manual', conversation: '', createdAt: 2, doneAt: 3, remindedAt: 0 },
          { id: 'p-miss', text: '早起跑步', dueAt: 0, status: 'missed', source: 'manual', conversation: '', createdAt: 4, doneAt: 5, remindedAt: 0 },
        ],
      }}
    />,
  )
  const promiseRegion = screen.getByRole('region', { name: lifeZh.lifePromises })
  const pendingGroup = promiseRegion.querySelector('[data-promise-group="pending"]') as HTMLElement
  const settledGroup = promiseRegion.querySelector('[data-promise-group="settled"]') as HTMLElement
  expect(pendingGroup).toBeTruthy()
  expect(settledGroup).toBeTruthy()
  expect(within(pendingGroup).getByText('周五一起看书')).toBeTruthy()
  expect(within(settledGroup).getByText('昨晚复盘笔记')).toBeTruthy()
  expect(within(settledGroup).getByText('早起跑步')).toBeTruthy()
  const undoButtons = within(settledGroup).getAllByRole('button', { name: lifeZh.lifeUndoPromiseDone })
  expect(undoButtons).toHaveLength(2)
  await act(async () => { fireEvent.click(undoButtons[0]!) })
  expect(props.onLife).toHaveBeenLastCalledWith({ kind: 'promise-status', id: 'p-done', status: 'pending' }, expect.any(AbortSignal))
  await act(async () => { fireEvent.click(undoButtons[1]!) })
  expect(props.onLife).toHaveBeenLastCalledWith({ kind: 'promise-status', id: 'p-miss', status: 'pending' }, expect.any(AbortSignal))
})

it('keeps manual review available in the writer when generation is unavailable', () => {
  const { onGenerate: _onGenerate, ...props } = fixture('life')
  render(<LifestylePanels {...props} />)
  fireEvent.click(screen.getByRole('button', { name: lifeZh.lifeOpenWriter }))
  fireEvent.click(screen.getByRole('button', { name: lifeZh.lifeMore }))
  expect(screen.queryByRole('menuitem', { name: lifeZh.lifeDaily })).toBeNull()
  fireEvent.click(screen.getByRole('menuitem', { name: lifeZh.lifeManualReview }))
  expect(screen.getByRole('textbox', { name: lifeZh.lifeReviewText })).toBeTruthy()
  expect(screen.queryByRole('menu')).toBeNull()
  expect(screen.queryByRole('button', { name: lifeZh.lifeOpenWriter })).toBeNull()
})

it('requires generation readiness and reports quiet background completion rather than claiming queued chat prompts', async () => {
  const props = { ...fixture('life'), canGenerate: false }
  const view = render(<LifestylePanels {...props} />)
  fireEvent.click(screen.getByRole('button', { name: lifeZh.lifeOpenWriter }))
  expect(within(screen.getByRole('region', { name: '日记 · 复盘' })).getByText('请先选择一个主会话，再发起生成。')).toBeTruthy()
  expect(screen.getByRole('button', { name: '现在写一篇' })).toHaveProperty('disabled', true)
  view.rerender(<LifestylePanels {...props} canGenerate />)
  fireEvent.change(screen.getByLabelText('日记和复盘日期'), { target: { value: '2026-11-10' } })
  expect(screen.queryByRole('button', { name: '周复盘' })).toBeNull()
  expect(screen.queryByPlaceholderText(lifeZh.lifePromisePlaceholder)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: lifeZh.lifePromiseAdd }))
  expect(screen.getByPlaceholderText(lifeZh.lifePromisePlaceholder)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: lifeZh.lifeMore }))
  await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: '周复盘' })) })
  expect(props.onGenerate).toHaveBeenCalledWith('weekly', '2026-11-10', expect.any(AbortSignal))
  expect(screen.getByRole('status').textContent).toContain('已在后台静默构思并保存')
})

it('shows today, tomorrow and recent plans, and saves routine settings without fabricating a result', async () => {
  const props = fixture('schedule')
  render(<LifestylePanels {...props} />)
  const segment = screen.getByText('整理草图').closest('li')!
  expect(within(segment).getByText('书桌 选出一张')).toBeTruthy()
  expect(within(segment).getByText('09:00–10:00')).toBeTruthy()
  expect(screen.getByText('昨天的计划')).toBeTruthy()
  fireEvent.change(screen.getByRole('spinbutton', { name: '几点醒' }), { target: { value: '8' } })
  fireEvent.change(screen.getByRole('textbox', { name: '当前作息说明' }), { target: { value: '今天醒得早' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存作息' })) })
  expect(props.onLife).toHaveBeenLastCalledWith({ kind: 'schedule', wakeHour: 8, sleepHour: 1, note: '今天醒得早' }, expect.any(AbortSignal))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: lifeZh.lifeThink })) })
  expect(props.onGenerate).toHaveBeenLastCalledWith('schedule', expect.any(String), expect.any(AbortSignal))
  expect(screen.getByRole('status').textContent).toContain('已在后台静默构思并保存')
})

it('keeps an unsaved draft when switching tabs and aborts pending work on unmount', async () => {
  const props = fixture('life')
  let signal: AbortSignal | undefined
  props.onLife.mockImplementationOnce((_command, current) => { signal = current; return new Promise<void>(() => {}) })
  const view = render(<LifestylePanels {...props} />)
  fireEvent.click(screen.getByRole('button', { name: lifeZh.lifeEntryActions }))
  fireEvent.click(screen.getByRole('menuitem', { name: '编辑日记' }))
  fireEvent.change(screen.getByRole('textbox', { name: '日记内容' }), { target: { value: '未完成的内容' } })
  view.rerender(<LifestylePanels {...props} tab="body" />)
  view.rerender(<LifestylePanels {...props} tab="life" />)
  expect(screen.getByRole('textbox', { name: '日记内容' })).toHaveProperty('value', '未完成的内容')
  fireEvent.click(screen.getByRole('button', { name: '保存日记' }))
  view.unmount()
  expect(signal?.aborted).toBe(true)
})

it('labels diary, review and plan times as manual-only without redundant per-field hints', () => {
  const props = fixture('life')
  const view = render(<LifestylePanels {...props} />)
  const settings = screen.getByRole('region', { name: lifeZh.lifeSettingsTitle })
  expect(within(settings).getByText(lifeZh.lifeManualOnly)).toBeTruthy()
  expect(within(settings).getByText(lifeZh.lifeNoSchedulerHint)).toBeTruthy()
  expect(within(settings).queryByText(/当前没有自动调度，只在你手动保存或点生成时生效/)).toBeNull()

  view.rerender(<LifestylePanels {...props} tab="schedule" />)
  const routine = screen.getByRole('region', { name: '作息时间' })
  expect(within(routine).getByText(lifeZh.lifeManualOnly)).toBeTruthy()
  expect(within(routine).getByText(lifeZh.lifeNoSchedulerHint)).toBeTruthy()
  expect(within(routine).queryByText(/当前没有自动调度，只在你手动保存或点生成时生效/)).toBeNull()
  expect(lifeEn.lifeManualOnly).toBe('Manual only')
  expect(lifeEn.lifeNoSchedulerHint).toContain('Nothing is scheduled automatically')
})

it('uses a Sunday-Saturday select for weekly review day and marks owner-written diaries', async () => {
  const props = { ...fixture('life'), life: { ...life, diary: [{ ...life.diary[0]!, source: 'owner-ui' }] } }
  render(<LifestylePanels {...props} />)
  const diary = within(screen.getByRole('list', { name: lifeZh.lifeJournalDiariesSection }))
  expect(diary.getByText('2026年11月12日').getAttribute('datetime')).toBe('2026-11-12')
  expect(diary.getByRole('heading', { name: '轻松' })).toBeTruthy()
  expect(diary.getByText(lifeZh.lifeManual)).toBeTruthy()
  expect(screen.queryByText(/0 是周日/)).toBeNull()
  expect(screen.queryByRole('spinbutton', { name: '周复盘（周几）' })).toBeNull()

  const weekday = screen.getByRole('combobox', { name: '周复盘（周几）' }) as HTMLSelectElement
  expect(Array.from(weekday.options).map(option => [option.value, option.textContent])).toEqual([
    ['0', lifeZh.lifeWeekSunday],
    ['1', lifeZh.lifeWeekMonday],
    ['2', lifeZh.lifeWeekTuesday],
    ['3', lifeZh.lifeWeekWednesday],
    ['4', lifeZh.lifeWeekThursday],
    ['5', lifeZh.lifeWeekFriday],
    ['6', lifeZh.lifeWeekSaturday],
  ])

  fireEvent.change(weekday, { target: { value: '0' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存生活设置' })) })
  expect(props.onLife).toHaveBeenCalledWith({ kind: 'settings', settings: { reviewWeeklyDay: 0 } }, expect.any(AbortSignal))

  fireEvent.change(weekday, { target: { value: '6' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存生活设置' })) })
  expect(props.onLife).toHaveBeenLastCalledWith({ kind: 'settings', settings: { reviewWeeklyDay: 6 } }, expect.any(AbortSignal))
})

it('does not leave the delete dialog visible over another tab', () => {
  const props = fixture('life'), view = render(<LifestylePanels {...props} />)
  fireEvent.click(within(screen.getByRole('region', { name: '承诺' })).getByRole('button', { name: '删除' }))
  expect(screen.getByRole('dialog', { name: '删除这条承诺？' })).toBeTruthy()
  view.rerender(<LifestylePanels {...props} tab="body" />)
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('retains midnight as 24:00 when editing a plan and refuses an empty plan', async () => {
  const today = life.today!
  const midnight = { start: '23:00', end: '24:00', activity: '休息', location: '', detail: '', with: '' }
  const current = { ...today, items: [...today.items, midnight] }
  const readDayPlan = vi.fn(async (date: string) => date === current.date ? current : null)
  const props = { ...fixture('schedule'), readDayPlan, life: { ...life, today: current } }
  render(<LifestylePanels {...props} />)
  fireEvent.change(screen.getByLabelText('选择日程日期'), { target: { value: '2026-11-13' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: lifeZh.lifeEditSelectedPlan })) })
  expect(screen.getByRole('textbox', { name: '结束时间 2' })).toHaveProperty('value', '24:00')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存日程' })) })
  const finalItems: unknown = expect.arrayContaining([expect.objectContaining({ end: '24:00' })])
  expect(props.onLife).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'dayplan', items: finalItems }), expect.any(AbortSignal))
  fireEvent.change(screen.getByLabelText('选择日程日期'), { target: { value: '2026-11-01' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: lifeZh.lifeEditSelectedPlan })) })
  expect(screen.getByRole('button', { name: '保存日程' })).toHaveProperty('disabled', true)
})

it('accepts a valid segment even when a manual plan has no title', async () => {
  const props = fixture('schedule')
  render(<LifestylePanels {...props} />)
  const editor = within(screen.getByRole('region', { name: '手动编辑日程' }))
  fireEvent.change(editor.getByLabelText('选择日程日期'), { target: { value: '2026-11-01' } })
  await act(async () => { fireEvent.click(editor.getByRole('button', { name: lifeZh.lifeEditSelectedPlan })) })
  fireEvent.click(editor.getByRole('button', { name: '添加时段' }))
  fireEvent.change(editor.getByRole('textbox', { name: '开始时间 1' }), { target: { value: '09:00' } })
  fireEvent.change(editor.getByRole('textbox', { name: '结束时间 1' }), { target: { value: '10:00' } })
  fireEvent.change(editor.getByRole('textbox', { name: '活动 1' }), { target: { value: '阅读' } })
  await act(async () => { fireEvent.click(editor.getByRole('button', { name: '保存日程' })) })
  expect(props.onLife).toHaveBeenCalledWith(expect.objectContaining({
    kind: 'dayplan', title: '', date: '2026-11-01',
    items: [{ start: '09:00', end: '10:00', activity: '阅读', location: '', detail: '', with: '' }],
  }), expect.any(AbortSignal))
})

it('shows the newest diary date and latest writing first without reordering the owner snapshot', () => {
  const first = life.diary[0]!
  const diary = [
    first,
    { ...first, id: 'same-day', createdAt: 2, text: '第二篇\n\n完整的第二段', source: 'companion-role' },
    { ...first, id: 'backdated', date: '2026-11-11', createdAt: 3, text: '刚补写的前一天' },
  ]
  render(<LifestylePanels {...fixture('life')} life={{ ...life, diary }} />)
  const list = screen.getByRole('list', { name: lifeZh.lifeJournalDiariesSection })
  const entries = within(list).getAllByRole('article')
  expect(entries[0]?.textContent).toContain('第二篇\n\n完整的第二段')
  expect(entries[1]?.textContent).toContain(first.text)
  expect(entries[2]?.textContent).toContain('刚补写的前一天')
  expect(diary.map(item => item.id)).toEqual([first.id, 'same-day', 'backdated'])
})

it('searches the complete journal even before earlier diary entries have been revealed', () => {
  const diary = Array.from({ length: 7 }, (_, index) => ({
    ...life.diary[0]!, id: String(index), createdAt: index, text: `日记第${index}篇`,
  }))
  render(<LifestylePanels {...fixture('life')} life={{ ...life, diary }} />)
  const list = within(screen.getByRole('list', { name: lifeZh.lifeJournalDiariesSection }))
  expect(list.getAllByRole('article')).toHaveLength(5)
  expect(list.queryByText('日记第0篇')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: companionDiaryZh.diaryFilterLabel }))
  const filter = screen.getByRole('searchbox')
  fireEvent.change(filter, { target: { value: '第0篇' } })
  expect(list.getByText('日记第0篇')).toBeTruthy()
  fireEvent.change(filter, { target: { value: '' } })
  fireEvent.click(screen.getByRole('button', { name: lifeZh.lifeMoreDiaries.replace('{count}', '2') }))
  expect(list.getAllByRole('article')).toHaveLength(7)
})

it('creates a new diary separately from editing the selected entry', async () => {
  const props = { ...fixture('life'), life: { ...life, diary: [life.diary[0]!, { ...life.diary[0]!, id: 'diary-2', text: '同日另一篇' }] } }
  render(<LifestylePanels {...props} />)
  const second = screen.getByText('同日另一篇').closest('article')!
  fireEvent.click(within(second).getByRole('button', { name: lifeZh.lifeEntryActions }))
  fireEvent.click(screen.getByRole('menuitem', { name: '编辑日记' }))
  fireEvent.change(screen.getByRole('textbox', { name: '日记内容' }), { target: { value: '保留第二条身份' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存日记' })) })
  expect(props.onLife).toHaveBeenLastCalledWith({ kind: 'diary-edit', id: 'diary-2', expectedText: '同日另一篇', expectedDate: '2026-11-12', expectedMoodLabel: '轻松', date: '2026-11-12', text: '保留第二条身份', moodLabel: '轻松' }, expect.any(AbortSignal))
  fireEvent.click(screen.getByRole('button', { name: lifeZh.lifeOpenWriter }))
  fireEvent.change(screen.getByLabelText('日记和复盘日期'), { target: { value: '2026-11-14' } })
  fireEvent.click(screen.getByRole('button', { name: '手动写日记' }))
  fireEvent.change(screen.getByRole('textbox', { name: '日记内容' }), { target: { value: '新日记' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存日记' })) })
  expect(props.onLife).toHaveBeenLastCalledWith({ kind: 'diary', date: '2026-11-14', text: '新日记', moodLabel: '' }, expect.any(AbortSignal))
})

it('reads the full future plan before opening an editor and submits that exact baseline', async () => {
  const baseline = { ...life.today!, date: '2026-11-15', title: '未来已有计划', hint: '保留提示' }
  const readDayPlan = vi.fn(async () => baseline)
  const props = fixture('schedule')
  render(<LifestylePanels {...props} readDayPlan={readDayPlan} />)
  fireEvent.change(screen.getByLabelText('选择日程日期'), { target: { value: baseline.date } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: lifeZh.lifeEditSelectedPlan })) })
  expect(readDayPlan).toHaveBeenCalledWith(baseline.date, expect.any(AbortSignal))
  expect(screen.getByRole('textbox', { name: '日程标题' })).toHaveProperty('value', baseline.title)
  fireEvent.change(screen.getByRole('textbox', { name: '日程标题' }), { target: { value: '编辑后的计划' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存日程' })) })
  expect(props.onLife).toHaveBeenCalledWith(expect.objectContaining({ kind: 'dayplan', expected: baseline, title: '编辑后的计划' }), expect.any(AbortSignal))
})

it('keeps the intimacy slider native and saves the same full-range draft with a proportional visual fill', async () => {
  const props = fixture('body')
  const view = render(<LifestylePanels {...props} />)
  const slider = screen.getByRole('slider', { name: lifeZh.lifeIntimacy })
  expect(slider).toHaveProperty('type', 'range')
  expect(slider).toHaveProperty('min', '0')
  expect(slider).toHaveProperty('max', '400')
  expect(slider).toHaveProperty('step', '1')
  expect(slider.style.getPropertyValue('--intimacy-fill')).toBe('15%')
  fireEvent.change(slider, { target: { value: '320' } })
  expect(slider).toHaveProperty('value', '320')
  expect(slider.style.getPropertyValue('--intimacy-fill')).toBe('80%')
  expect(slider.closest('label')?.parentElement?.textContent).toContain('320')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: lifeZh.lifeSaveBody })) })
  expect(props.onBody).toHaveBeenCalledWith({ intimacy: 320 }, expect.any(AbortSignal))
  view.rerender(<LifestylePanels {...props} ready={false} />)
  expect(slider).toHaveProperty('disabled', true)
})

it('marks only today’s active segment, switches at the minute boundary and stops when hidden', () => {
  vi.useFakeTimers()
  try {
    vi.setSystemTime(new Date(2026, 10, 13, 9, 59, 59))
    const props = fixture('schedule')
    const today = life.today!
    const next = { ...today.items[0]!, start: '10:00', end: '11:00', activity: '读书' }
    const plan = { ...today, items: [...today.items, next] }
    const plans = { ...life, today: plan, tomorrow: { ...plan, date: '2026-11-14' } }
    const view = render(<LifestylePanels {...props} life={plans} />)
    const activeItem = () => screen.getByText(lifeZh.lifeNowMarker).closest('li')
    expect(activeItem()?.getAttribute('aria-current')).toBe('time')
    expect(activeItem()?.textContent).toContain('整理草图')
    act(() => { vi.advanceTimersByTime(1000) })
    expect(activeItem()?.textContent).toContain('读书')
    act(() => { vi.advanceTimersByTime(3_600_000) })
    expect(screen.queryByText(lifeZh.lifeNowMarker)).toBeNull()
    view.rerender(<LifestylePanels {...props} life={plans} tab="body" />)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('previews the current part of a long plan and preserves the complete routine when folding', async () => {
  const today = life.today!
  const items = Array.from({ length: 7 }, (_, i) => ({
    ...today.items[0]!, start: `${10 + i}:00`, end: `${11 + i}:00`, activity: `日程 ${i}`,
  }))
  const blocks = items.map((_, i) => ({ start: 10 + i, end: 11 + i, text: `作息 ${i}` }))
  const props = fixture('schedule')
  vi.useFakeTimers()
  try {
    vi.setSystemTime(new Date(2026, 10, 13, 16, 30))
    render(<LifestylePanels {...props} life={{ ...life, today: { ...today, items }, schedule: { ...life.schedule, blocks } }} />)
    const plan = within(screen.getByRole('region', { name: lifeZh.lifeToday }))
    expect(plan.getByText('日程 6').closest('li')?.getAttribute('aria-current')).toBe('time')
    expect(plan.getAllByRole('listitem')).toHaveLength(4)
    expect(plan.getAllByText(/书桌/u)).toHaveLength(1)
    expect(plan.queryByText('选出一张')).toBeNull()
    const expand = lifeZh.lifeExpandPlan.replace('{count}', '7')
    fireEvent.click(plan.getByRole('button', { name: expand }))
    expect(plan.getAllByRole('listitem')).toHaveLength(7)
    expect(plan.getAllByText(/书桌/u)).toHaveLength(1)
    expect(plan.getAllByText('选出一张')).toHaveLength(7)
    const routine = within(screen.getByRole('region', { name: '作息时间' }))
    expect(routine.queryByLabelText('活动 7')).toBeNull()
    fireEvent.click(routine.getByRole('button', { name: expand }))
    fireEvent.change(routine.getByLabelText('活动 7'), { target: { value: '阅读' } })
    fireEvent.click(routine.getByRole('button', { name: lifeZh.lifeCollapsePlan }))
    await act(async () => { fireEvent.click(routine.getByRole('button', { name: lifeZh.lifeSaveSchedule })) })
    expect(props.onLife).toHaveBeenCalledWith(expect.objectContaining({
      blocks: [...blocks.slice(0, 6), { ...blocks[6], text: '阅读' }], expectedBlocks: blocks,
    }), expect.any(AbortSignal))
  } finally {
    vi.useRealTimers()
  }
})

it('shows a shared plan note once but keeps distinct locations and the two dates separate', () => {
  const hint = '这两天在附近走走。'
  const first = life.today!.items[0]!
  const today = { ...life.today!, hint, items: [
    first, { ...first, start: '10:00', end: '11:00', activity: '看展', location: '美术馆', detail: '' },
  ] }
  const tomorrow = { ...life.today!, date: '2026-11-14', hint }
  render(<LifestylePanels {...fixture('schedule')} life={{ ...life, today, tomorrow }} />)
  expect(screen.getAllByText(hint)).toHaveLength(1)
  const plan = within(screen.getByRole('region', { name: lifeZh.lifeToday }))
  expect(plan.getByText('书桌 选出一张')).toBeTruthy()
  expect(plan.getByText('美术馆')).toBeTruthy()
  expect(within(screen.getByRole('region', { name: lifeZh.lifeTomorrow })).queryByText('看展')).toBeNull()
})

it('shows saved schedule blocks after opening routine settings', () => {
  const props = {
    ...fixture('schedule'),
    life: { ...life, schedule: { ...life.schedule, blocks: [{ start: 9, end: 11, text: '专注写代码' }] } },
  }
  const view = render(<LifestylePanels {...props} />)
  expect(view.container.querySelector('details')).toBeNull()
  expect(screen.getByText(lifeZh.lifeScheduleBlocks)).toBeTruthy()
  expect(screen.getByRole('textbox', { name: '活动 1' })).toHaveProperty('value', '专注写代码')
})

it('shows active auto-schedule status in SchedulePane when autoScheduleEnabled is true', () => {
  const props = {
    ...fixture('schedule'),
    life: {
      ...life,
      settings: {
        ...life.settings,
        autoScheduleEnabled: true,
        autoScheduleSessionId: 'session-a',
      },
    },
  }
  render(<LifestylePanels {...props} />)
  const routine = screen.getByRole('region', { name: '作息时间' })
  expect(within(routine).getByText(lifeZh.lifeAutoScheduleActiveBadge)).toBeTruthy()
  expect(within(routine).queryByText(lifeZh.lifeManualOnly)).toBeNull()
  expect(within(routine).queryByText(lifeZh.lifeNoSchedulerHint)).toBeNull()
  expect(within(routine).queryByText(/按设定时间自动生成/)).toBeNull()
})

it('allows saving auto-schedule enabled without selecting any conversation', async () => {
  const onConfigureAutoSchedule = vi.fn(async (_enabled: boolean, _sessionId: string | null, _signal: AbortSignal) => {})
  const props = {
    ...fixture('life'),
    onConfigureAutoSchedule,
    life: {
      ...life,
      settings: {
        ...life.settings,
        autoScheduleEnabled: false,
        autoScheduleSessionId: null,
      },
    },
  }
  render(<LifestylePanels {...props} />)
  const settingsRegion = screen.getByRole('region', { name: lifeZh.lifeSettingsTitle })
  const autoSection = screen.getByRole('region', { name: lifeZh.lifeAutoScheduleTitle })
  const checkbox = within(autoSection).getByLabelText(lifeZh.lifeAutoScheduleEnabled)
  const select = within(autoSection).getByLabelText(lifeZh.lifeAutoScheduleSession)
  const saveBtn = within(settingsRegion).getByRole('button', { name: lifeZh.lifeSaveSettings })

  expect(checkbox).toHaveProperty('checked', false)
  expect(select).toHaveProperty('value', '')
  expect(saveBtn).toHaveProperty('disabled', true)

  fireEvent.click(checkbox)
  expect(checkbox).toHaveProperty('checked', true)
  expect(select).toHaveProperty('value', '')
  expect(within(autoSection).queryByText(lifeZh.lifeAutoScheduleNeedSession)).toBeNull()
  expect(saveBtn).toHaveProperty('disabled', false)

  await act(async () => {
    fireEvent.click(saveBtn)
  })
  expect(onConfigureAutoSchedule).toHaveBeenCalledWith(true, null, expect.any(AbortSignal))
  expect(screen.getByRole('status').textContent).toContain(lifeZh.lifeSaved)
})

it('does not render any simulated pill tag in BodyPane or SchedulePane including empty dayType plans', () => {
  const bodyView = render(<LifestylePanels {...fixture('body')} />)
  expect(screen.queryByText(lifeZh.lifeSimulated)).toBeNull()
  bodyView.unmount()

  const scheduleProps = fixture('schedule')
  const scheduleView = render(<LifestylePanels {...scheduleProps} />)
  expect(screen.queryByText(lifeZh.lifeSimulated)).toBeNull()
  const dayTypeNode = within(screen.getByRole('region', { name: lifeZh.lifeToday })).getByText('日常')
  const notSetNode = within(screen.getByRole('region', { name: lifeZh.lifeTomorrow })).getByText(lifeZh.lifeNotSet)
  const manualOnlyNode = within(screen.getByRole('region', { name: '作息时间' })).getByText(lifeZh.lifeManualOnly)
  expect(dayTypeNode.getAttribute('data-tone')).toBeNull()
  expect(notSetNode.getAttribute('data-tone')).toBeNull()
  expect(manualOnlyNode.getAttribute('data-tone')).toBeNull()

  // Existing plan with blank dayType omits extra tag completely instead of falling back to "模拟"
  scheduleView.rerender(
    <LifestylePanels
      {...scheduleProps}
      life={{ ...life, today: { ...life.today!, dayType: '' } }}
    />,
  )
  const todayRegion = screen.getByRole('region', { name: lifeZh.lifeToday })
  expect(within(todayRegion).queryByText(lifeZh.lifeSimulated)).toBeNull()
  expect(within(todayRegion).queryByText(lifeZh.lifeNotSet)).toBeNull()
  expect(screen.queryByText(lifeZh.lifeSimulated)).toBeNull()
})

it('sanitizes legacy persisted 模拟周期 note prose and removes visible 模拟 wording from BodyPane', () => {
  const legacyNote = '平时状态平稳，精神和身体感受随休息、活动与模拟周期自然变化。'
  const props = fixture('body')
  const view = render(
    <LifestylePanels
      {...props}
      body={{ ...body, symptoms: [], config: { ...body.config, note: legacyNote } }}
    />,
  )
  expect(view.container.textContent).not.toContain('模拟')
  expect(screen.getByText('平时状态平稳，精神和身体感受随休息、活动与作息节律自然变化。')).toBeTruthy()
  expect(screen.getByRole('textbox', { name: lifeZh.lifeBodyNote })).toHaveProperty('value', '')
  expect(screen.getByRole('switch', { name: '启用身体状态' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: new RegExp(lifeZh.lifeBodyActions) }))
  expect(screen.getByRole('group', { name: '调整当前状态' })).toBeTruthy()
  expect(screen.getByText('暂无身体不适感受。')).toBeTruthy()
})

it('applies unified 3-family semantic meter tones, honest 0-value empty track, and alert value highlights', () => {
  expect(physicalVitalTone(22)).toBe('rose')
  expect(physicalVitalTone(29)).toBe('rose')
  expect(physicalVitalTone(30)).toBe('amber')
  expect(physicalVitalTone(55)).toBe('amber')
  expect(physicalVitalTone(56)).toBe('green')
  expect(physicalVitalTone(66)).toBe('green')

  expect(stressTone(4)).toBe('slate')
  expect(stressTone(39)).toBe('slate')
  expect(stressTone(40)).toBe('amber')
  expect(stressTone(70)).toBe('amber')
  expect(stressTone(71)).toBe('rose')

  const props = fixture('body')
  const view = render(
    <LifestylePanels
      {...props}
      body={{
        ...body,
        derived: [
          { key: 'energy', label: '活力', value: 0 },
          { key: 'valence', label: '愉悦度', value: 60 },
          { key: 'clinginess', label: '亲近感', value: 52 },
          { key: 'irritability', label: '烦躁', value: 4 },
          { key: 'loneliness', label: '孤独感', value: 30 },
          { key: 'dominance', label: '掌控感', value: 55 },
        ],
        physical: { ...body.physical, hunger: 0.34, thirst: 0.64, sleepiness: 0.78 },
      }}
    />,
  )

  const meterRowOf = (name: string): HTMLElement =>
    screen.getByRole('meter', { name }).closest('[data-tone]') as HTMLElement
  const meterToneOf = (name: string): string | null =>
    meterRowOf(name).getAttribute('data-tone')

  expect(meterToneOf('活力')).toBe('rose')
  expect(meterToneOf('愉悦度')).toBe('pink')
  expect(meterToneOf('亲近感')).toBe('pink')
  expect(meterToneOf('烦躁')).toBe('slate')
  expect(meterToneOf('孤独感')).toBe('slate')
  expect(meterToneOf('掌控感')).toBe('violet')
  expect(meterToneOf('饱腹度')).toBe('green')
  expect(meterToneOf('水分')).toBe('amber')
  expect(meterToneOf('精力')).toBe('rose')
  expect(meterRowOf('饱腹度').dataset.vital).toBe('satiety')
  expect(meterRowOf('水分').dataset.vital).toBe('hydration')
  expect(meterRowOf('精力').dataset.vital).toBe('energy')

  const energyMeter = screen.getByRole('meter', { name: '活力' })
  const energyTrack = energyMeter.parentElement!
  const energyFill = energyTrack.querySelector('span[aria-hidden="true"]') as HTMLElement
  expect(energyTrack.getAttribute('data-depleted')).toBeNull()
  expect(energyFill.getAttribute('data-depleted')).toBeNull()
  expect(energyFill.getAttribute('data-nonzero')).toBeNull()
  expect(energyFill.style.transform).toBe('scaleX(0)')
  expect(meterRowOf('活力').querySelector('[data-alert="true"]')?.textContent).toBe('0')

  const irritabilityFill = screen.getByRole('meter', { name: '烦躁' }).parentElement?.querySelector('span[aria-hidden="true"]') as HTMLElement
  expect(irritabilityFill.getAttribute('data-nonzero')).toBe('true')
  expect(irritabilityFill.style.transform).toBe('scaleX(0.04)')
  expect(meterRowOf('烦躁').querySelector('[data-alert="true"]')).toBeNull()
  expect(meterRowOf('精力').querySelector('[data-alert="true"]')?.textContent).toBe('22%')

  // Mid vitality (30) switches to amber, clears alert, and marks fill nonzero; high irritability alerts
  view.rerender(
    <LifestylePanels
      {...props}
      body={{
        ...body,
        derived: [
          { key: 'energy', label: '活力', value: 30 },
          { key: 'irritability', label: '烦躁', value: 78 },
        ],
      }}
    />,
  )
  expect(meterToneOf('活力')).toBe('amber')
  expect(meterRowOf('活力').querySelector('[data-alert="true"]')).toBeNull()
  expect(screen.getByRole('meter', { name: '活力' }).parentElement?.querySelector('span[aria-hidden="true"]')?.getAttribute('data-nonzero')).toBe('true')
  expect(meterToneOf('烦躁')).toBe('rose')
  expect(meterRowOf('烦躁').querySelector('[data-alert="true"]')?.textContent).toBe('78')
})

it('collapses 今日节律 by default inside .nowStrip and expands on demand with 进行中 badge and clean summary', async () => {
  const ambient: CompanionAmbientNow = {
    simulated: true,
    activity: '夜间睡眠',
    location: '虚拟小屋',
    start: '00:00',
    end: '08:00',
    resting: 'sleep',
    duePromises: [],
    timeline: [
      { title: '夜间睡眠', start: '00:00', end: '08:00', kind: 'rest', active: true },
      { title: '早餐与整理', start: '08:00', end: '09:00', kind: 'routine', active: false },
    ],
    summary: '夜间睡眠 • 虚拟小屋 • 睡着了',
  }
  const t = ((key: MemoryKey, vars?: Record<string, string | number>) => {
    let text: string = zh[key]
    if (vars !== undefined) {
      for (const [k, v] of Object.entries(vars)) text = text.replace(`{${k}}`, String(v))
    }
    return text
  }) as Parameters<typeof CompanionLifestyle>[0]['t']

  const today = { ...life.today!, date: localDay(), items: [
    { ...life.today!.items[0]!, start: ambient.start, end: ambient.end, activity: ambient.activity, location: ambient.location },
  ] }
  const view = render(
    <CompanionLifestyle
      active
      t={t}
      useResource={(() => ({ status: 'live', value: { life: { ...life, today }, body }, failure: undefined })) as never}
      companionActions={{
        ambientOverview: vi.fn(async () => ambient),
      }}
    />,
  )

  await waitFor(() => { expect(screen.getByText('此刻 夜间睡眠')).toBeTruthy() })
  const nowSection = screen.getByRole('region', { name: lifeZh.lifeNowTitle })
  expect(within(nowSection).getByText('00:00–08:00')).toBeTruthy()
  expect(within(nowSection).getByText('睡着了 地点：虚拟小屋')).toBeTruthy()
  expect(nowSection.textContent).not.toMatch(/[•●]/u)
  expect(nowSection.querySelector('[data-tone="info"]')).toBeNull()

  // Collapsed at rest to keep body telemetry above the fold
  const toggle = within(nowSection).getByRole('button', { name: new RegExp(lifeZh.lifeNowRhythmShow) })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(within(nowSection).queryByText(lifeZh.lifeNowRhythmHeading)).toBeNull()
  expect(within(nowSection).queryByText('进行中')).toBeNull()
  expect(view.container.querySelectorAll('[data-active="true"]')).toHaveLength(0)

  // Expanding reveals the tabular timeline and active marker
  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(toggle.textContent).toContain(lifeZh.lifeNowRhythmHide)
  expect(within(nowSection).getByText(lifeZh.lifeNowRhythmHeading)).toBeTruthy()
  expect(within(nowSection).getByText('进行中')).toBeTruthy()
  expect(within(nowSection).getByText('早餐与整理')).toBeTruthy()
  expect(view.container.querySelectorAll('[data-active="true"]')).toHaveLength(1)

  // The schedule already has a full list. Don't repeat it above the two dates.
  fireEvent.click(screen.getByRole('tab', { name: lifeZh.lifeRoutine }))
  expect(screen.queryByText('此刻 夜间睡眠')).toBeNull()
  expect(screen.queryByText(lifeZh.lifeNowRhythmHeading)).toBeNull()
  expect(within(screen.getByRole('region', { name: lifeZh.lifeToday })).getByText('夜间睡眠')).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: lifeZh.lifeDiaryReview }))
  const restoredToggle = screen.getByRole('button', { name: new RegExp(lifeZh.lifeNowRhythmHide) })
  fireEvent.click(restoredToggle)
  expect(restoredToggle.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByText(lifeZh.lifeNowRhythmHeading)).toBeNull()
})

it('renders Day-8 schedule forecast rationale hint inside PlanCard when present and omits empty hint', () => {
  const hintText = '参考近 7 天：延续上周五书店节奏，近期专注推进偏多，今日补足户外换景。'
  const props = fixture('schedule')
  const view = render(
    <LifestylePanels
      {...props}
      life={{
        ...life,
        today: { ...life.today!, hint: hintText },
      }}
    />,
  )
  const todayRegion = screen.getByRole('region', { name: lifeZh.lifeToday })
  expect(within(todayRegion).getByText(hintText)).toBeTruthy()
  expect(within(todayRegion).queryByRole('button', { name: lifeZh.lifeReplanToday })).toBeNull()
  expect(within(todayRegion).queryByRole('button', { name: lifeZh.lifeGenerateToday })).toBeNull()

  view.rerender(<LifestylePanels {...props} life={{ ...life, today: { ...life.today!, hint: '   ' } }} />)
  expect(within(screen.getByRole('region', { name: lifeZh.lifeToday })).queryByText(hintText)).toBeNull()

  const boilerplate = '内置冬日作息模板，会随星期与季节轮换场景和活动，并在配置模型后由搭子自主定制。'
  view.rerender(
    <LifestylePanels
      {...props}
      life={{
        ...life,
        today: { ...life.today!, hint: boilerplate },
        tomorrow: { ...life.tomorrow!, hint: boilerplate },
      }}
    />,
  )
  expect(screen.queryByText(boilerplate)).toBeNull()
  expect(screen.getByText(lifeZh.lifeDefaultPlanHint)).toBeTruthy()
})

it('clears stale auto-generated or model-authored forecast hint when owner manually edits and saves a dayplan, and rejects empty schedule blocks', async () => {
  const baseline = { ...life.today!, date: '2026-11-16', title: '自动生成日', source: 'autonomous', hint: '周五按默认健康作息自然排布。' }
  const readDayPlan = vi.fn(async () => baseline)
  const props = fixture('schedule')
  render(<LifestylePanels {...props} readDayPlan={readDayPlan} />)
  fireEvent.change(screen.getByLabelText('选择日程日期'), { target: { value: baseline.date } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: lifeZh.lifeEditSelectedPlan })) })
  fireEvent.change(screen.getByRole('textbox', { name: '日程标题' }), { target: { value: '主人手改日程' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存日程' })) })
  expect(props.onLife).toHaveBeenCalledWith(expect.objectContaining({
    kind: 'dayplan',
    title: '主人手改日程',
    hint: '',
  }), expect.any(AbortSignal))

  // Adding a blank schedule block must disable save until activity text is non-empty.
  fireEvent.click(screen.getByRole('button', { name: lifeZh.lifeAddScheduleBlock }))
  expect(screen.getByRole('button', { name: lifeZh.lifeSaveSchedule }).hasAttribute('disabled')).toBe(true)
})

it('refreshes Host state when step 1 of multi-step save succeeds and step 2 throws in LifePane and SchedulePane', async () => {
  // 1. LifePane: settings save succeeds, then onConfigureAutoSchedule throws -> must call onRefresh
  const lifeProps = fixture('life')
  const onConfigureAutoSchedule = vi.fn(async () => {
    throw new Error('scheduler busy')
  })
  const lifeView = render(
    <LifestylePanels
      {...lifeProps}
      onConfigureAutoSchedule={onConfigureAutoSchedule}
      life={{
        ...life,
        settings: { ...life.settings, autoScheduleEnabled: true, autoScheduleSessionId: null },
      }}
    />,
  )
  const lifeSettings = screen.getByRole('region', { name: lifeZh.lifeSettingsTitle })
  fireEvent.change(within(lifeSettings).getByRole('spinbutton', { name: lifeZh.lifeDiaryHour }), { target: { value: '21' } })
  fireEvent.click(within(lifeSettings).getByLabelText(lifeZh.lifeAutoScheduleEnabled))

  await act(async () => {
    fireEvent.click(within(lifeSettings).getByRole('button', { name: lifeZh.lifeSaveSettings }))
  })
  expect(lifeProps.onLife).toHaveBeenCalledWith({ kind: 'settings', settings: { diaryHour: 21 } }, expect.any(AbortSignal))
  expect(onConfigureAutoSchedule).toHaveBeenCalledTimes(1)
  expect(lifeProps.onRefresh).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('alert').textContent).toContain('scheduler busy')
  // Unsaved autoSchedule toggle draft stays preserved so user can retry step 2
  expect(within(lifeSettings).getByLabelText(lifeZh.lifeAutoScheduleEnabled)).toHaveProperty('checked', false)
  lifeView.unmount()

  // 2. SchedulePane: settings save succeeds, then schedule save throws -> must call onRefresh
  const schedProps = fixture('schedule')
  schedProps.onLife.mockImplementation(async (command) => {
    if (command.kind === 'schedule') throw new Error('schedule conflict')
  })
  render(<LifestylePanels {...schedProps} />)
  const routine = screen.getByRole('region', { name: '作息时间' })
  fireEvent.change(within(routine).getByRole('spinbutton', { name: lifeZh.lifeDayplanHour }), { target: { value: '20' } })
  fireEvent.change(within(routine).getByRole('spinbutton', { name: lifeZh.lifeWakeHour }), { target: { value: '7' } })

  await act(async () => {
    fireEvent.click(within(routine).getByRole('button', { name: lifeZh.lifeSaveSchedule }))
  })
  expect(schedProps.onLife).toHaveBeenNthCalledWith(1, { kind: 'settings', settings: { dayplanHour: 20 } }, expect.any(AbortSignal))
  expect(schedProps.onLife).toHaveBeenNthCalledWith(2, expect.objectContaining({ kind: 'schedule', wakeHour: 7 }), expect.any(AbortSignal))
  expect(schedProps.onRefresh).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('alert').textContent).toContain('schedule conflict')
  expect(within(routine).getByRole<HTMLInputElement>('spinbutton', { name: lifeZh.lifeWakeHour }).value).toBe('7')
})

it('disables auto-schedule controls when onConfigureAutoSchedule is unmounted and avoids lifeActionFailed', async () => {
  const props = {
    ...fixture('life'),
    sessionOptions: [{ id: 'session-live-1', label: '主会话 A', live: true }],
    actionSessionId: 'session-live-1',
    life: {
      ...life,
      settings: {
        ...life.settings,
        autoScheduleEnabled: true,
        autoScheduleSessionId: 'session-live-1',
      },
    },
  }
  const view = render(<LifestylePanels {...props} />)
  const settingsRegion = screen.getByRole('region', { name: lifeZh.lifeSettingsTitle })
  const autoSection = screen.getByRole('region', { name: lifeZh.lifeAutoScheduleTitle })
  const checkbox = within(autoSection).getByLabelText(lifeZh.lifeAutoScheduleEnabled)
  const select = within(autoSection).getByLabelText(lifeZh.lifeAutoScheduleSession)
  const saveBtn = within(settingsRegion).getByRole('button', { name: lifeZh.lifeSaveSettings })

  // Without onConfigureAutoSchedule, both checkbox and session select must stay disabled
  // even when committed autoScheduleEnabled is true.
  expect(checkbox).toHaveProperty('disabled', true)
  expect(select).toHaveProperty('disabled', true)
  expect(saveBtn).toHaveProperty('disabled', true)

  // Editing an ordinary life setting still saves cleanly without throwing lifeActionFailed.
  fireEvent.change(within(settingsRegion).getByRole('spinbutton', { name: lifeZh.lifeDiaryHour }), { target: { value: '21' } })
  expect(saveBtn).toHaveProperty('disabled', false)
  await act(async () => {
    fireEvent.click(saveBtn)
  })
  expect(props.onLife).toHaveBeenCalledWith({ kind: 'settings', settings: { diaryHour: 21 } }, expect.any(AbortSignal))
  expect(screen.queryByRole('alert')).toBeNull()

  // Once onConfigureAutoSchedule is mounted, checkbox enables and select tracks autoEnabled.
  const onConfigureAutoSchedule = vi.fn(async (_enabled: boolean, _sessionId: string | null, _signal: AbortSignal) => {})
  view.rerender(<LifestylePanels {...props} onConfigureAutoSchedule={onConfigureAutoSchedule} />)
  expect(checkbox).toHaveProperty('disabled', false)
  expect(select).toHaveProperty('disabled', false)
  fireEvent.click(checkbox)
  expect(checkbox).toHaveProperty('checked', false)
  expect(select).toHaveProperty('disabled', true)
})
