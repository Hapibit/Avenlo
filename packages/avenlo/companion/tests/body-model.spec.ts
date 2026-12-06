import { describe, expect, it } from 'vitest'
import { cycleCalendar, cycleDay, cycleForecast, effectiveCycleDays, hormoneLevels, phaseOf, phaseOnDate } from '../src/body.ts'

const body = { cycleStart: '2026-11-02', cycleDays: 28, periodDays: 5, jitter: 0 }

describe('ported home body cycle calculations', () => {
  it('keeps an unset cycle explicit rather than inventing a start date', () => {
    expect(cycleDay({ ...body, cycleStart: '' }, '2026-11-13')).toBe(0)
    expect(cycleForecast({ ...body, cycleStart: '' }, '2026-11-13')).toBeNull()
    expect(phaseOnDate({ ...body, cycleStart: '' }, '2026-11-13', '2026-11-13')).toBeNull()
  })

  it('uses the same jittered length in the calendar, phase and forecast', () => {
    const current = { ...body, jitter: 2 }
    expect(effectiveCycleDays(current)).toBe(30)
    expect(cycleDay(current, '2026-11-27')).toBe(26)
    expect(phaseOf(26, current)).toBe('luteal')
    expect(phaseOnDate(current, '2026-11-27', '2026-11-13')).toEqual({ day: 26, phase: 'luteal', predicted: false })
    expect(cycleForecast(current, '2026-11-27')).toMatchObject({ cycleDays: 30, daysToNext: 5, nextStart: '2026-12-02' })
  })

  it('retains the reference piecewise hormone estimates and one-day forecast margin', () => {
    expect(hormoneLevels(body, '2026-11-13')).toMatchObject({ day: 12, cycleDays: 28, ovulationAt: 14, estrogen: 72, progesterone: 8, lh: 12 })
    expect(cycleForecast(body, '2026-11-13')).toMatchObject({ daysToNext: 17, nextStart: '2026-11-30', nextStartEarly: '2026-11-29', nextStartLate: '2026-12-01' })
  })

  it('builds a month with stable date-only arithmetic across February and cycle boundaries', () => {
    const calendar = cycleCalendar({ ...body, cycleStart: '2028-02-01' }, '2028-02', '2028-02-13')
    expect(calendar).toHaveLength(29)
    expect(calendar[0]).toMatchObject({ date: '2028-02-01', day: 1, phase: 'period', predicted: false })
    expect(calendar[28]).toMatchObject({ date: '2028-02-29', day: 1, phase: 'period', predicted: true })
  })

  it('rejects invalid dates and settings instead of producing NaN model state', () => {
    expect(() => cycleDay(body, '2026-02-30')).toThrow(/date/u)
    expect(() => cycleCalendar(body, '2026-13', '2026-11-13')).toThrow(/month/u)
    expect(() => effectiveCycleDays({ ...body, cycleDays: Number.NaN })).toThrow(/cycle/u)
    expect(() => effectiveCycleDays({ ...body, jitter: 3 })).toThrow(/jitter/u)
    expect(() => phaseOf(1, { ...body, periodDays: 29 })).toThrow(/period/u)
  })
})
