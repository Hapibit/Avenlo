import { describe, expect, it } from 'vitest'
import {
  builtinDayPlan,
  defaultLifeSettings,
  defaultSchedule,
  normalizeDayPlanItems,
  normalizeScheduleBlocks,
  periodKey,
} from '../src/life.ts'
import type { DayPlanItem } from '../src/life.ts'

const item = (start: string, end: string, activity: string): DayPlanItem => ({ start, end, activity, location: '家', detail: '', with: '' })

describe('life source model', () => {
  it('retains the healthy defaults, distinct weekday/weekend dayplans, and normalized schedule blocks', () => {
    expect(defaultLifeSettings()).toEqual({
      moodEnabled: true, diaryEnabled: true, diaryHour: 23, reviewEnabled: true,
      reviewWeeklyDay: 0, reviewMonthlyDay: 1, promiseEnabled: true,
      scheduleEnabled: true, scheduleEvolveHours: 24, dayplanEnabled: true, dayplanHour: 22,
    })
    const schedule = defaultSchedule()
    expect(schedule).toMatchObject({ wakeHour: 8, sleepHour: 23, note: '', evolvedAt: 0, updatedAt: 0 })
    expect(schedule.blocks).toHaveLength(7)
    expect(schedule.blocks[0]!.start).toBe(8)
    expect(schedule.blocks.at(-1)!.end).toBe(23)
    schedule.blocks[0]!.text = 'changed'
    expect(defaultSchedule().blocks[0]!.text).not.toBe('changed')

    const now = Date.now()
    const weekdayPlan = builtinDayPlan('2026-11-26', now)
    const nextDayPlan = builtinDayPlan('2026-11-27', now)
    const weekendPlan = builtinDayPlan('2026-11-28', now)
    expect(weekdayPlan.items[0]).toMatchObject({ start: '00:00', end: '08:00', activity: '夜间睡眠' })
    expect(weekdayPlan.items.at(-1)).toMatchObject({ start: '23:00', end: '24:00', activity: '夜间休息' })
    expect(weekendPlan.items[0]).toMatchObject({ start: '00:00', end: '08:30', activity: '夜间睡眠' })
    expect(weekdayPlan.title).not.toBe(nextDayPlan.title)
    expect(weekdayPlan.dayType).toBe('工作日日常')
    expect(weekendPlan.dayType).toBe('周末松弛日常')

    expect(normalizeScheduleBlocks([
      { start: 12, end: 14, text: '午休' },
      { start: 9, end: 13, text: '上午专注' },
      { start: 18, end: 17, text: '无效' },
    ])).toEqual([
      { start: 9, end: 13, text: '上午专注' },
      { start: 13, end: 14, text: '午休' },
    ])
  })

  it.each([
    ['2020-12-31', '2020-W53'], ['2021-01-01', '2020-W53'], ['2021-01-04', '2021-W01'],
    ['2022-01-01', '2021-W52'], ['2019-12-30', '2020-W01'], ['2024-12-30', '2025-W01'],
  ])('uses the ISO week-year for %s', (date, week) => {
    expect(periodKey('weekly', date)).toBe(week)
  })

  it('uses the selected calendar day for daily and monthly reviews', () => {
    expect(periodKey('daily', '2024-02-29')).toBe('2024-02-29')
    expect(periodKey('monthly', '2024-02-29')).toBe('2024-02')
    for (const date of ['2025-02-29', '2026-13-01', '2026-04-31', '../secret', '2026-1-01']) {
      expect(() => periodKey('daily', date)).toThrow()
    }
  })

  it('sorts activities, clips overlaps and fills gaps through 24:00', () => {
    expect(normalizeDayPlanItems([item('12:00', '13:00', '午饭'), item('09:00', '12:30', '看书')])).toEqual([
      item('00:00', '09:00', '还在睡'), item('09:00', '12:30', '看书'),
      item('12:30', '13:00', '午饭'), item('13:00', '24:00', '睡前发呆'),
    ])
  })

  it('rejects invalid clock values instead of creating impossible time segments', () => {
    for (const bad of [item('25:00', '26:00', 'x'), item('12:90', '14:00', 'x'), item('24:00', '24:00', 'x'),
      item('10:00', '24:01', 'x'), item('10:00', '09:00', 'x')]) {
      expect(() => normalizeDayPlanItems([bad])).toThrow()
    }
    expect(normalizeDayPlanItems([item('1:03', '02:00', '阅读')])[1]).toMatchObject({ start: '01:03', end: '02:00', activity: '阅读' })
    expect(() => normalizeDayPlanItems([])).toThrow()
  })
})
