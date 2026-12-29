import { expect, it } from 'vitest'
import * as model from '../src/model.ts'

// 缺失新实现时仍收集测试，让每个用例在实际调用处报告未实现。
const {
  applyMoodEvent,
  applyVitalsEvent,
  createCircadianVitals,
  createMood,
  createVitals,
  decayMood,
  follow,
  nightLevel,
  settleVitals,
} = model

const HOUR = 3_600_000
const local = (hour: number) => new Date(2026, 10, 12, hour, 0, 0, 0).getTime()

it('copies home defaults and follow half-life values including its minimum tau', () => {
  expect(createVitals(123)).toEqual({ current: { hunger: 0.35, thirst: 0.25, sleepiness: 0.20 }, updatedAt: 123, lastSource: null })
  expect(follow(0.2, 0.8, 2, 2)).toBeCloseTo(0.5, 14)
  expect(follow(0.2, 0.8, 4, 2)).toBeCloseTo(0.65, 14)
  expect(follow(0.2, 0.8, 0.05, 0)).toBeCloseTo(0.5, 14)
  expect(follow(0.2, 0.8, 0, 0.7)).toBe(0.2)
})
it.each([[20, 0], [21, 0.55], [22, 0.63], [23, 0.71], [0, 0.79], [1, 0.87], [2, 0.95], [3, 1], [6, 1], [7, 0]])('copies the home night target at local hour %s', (hour, expected) => {
  expect(nightLevel(hour)).toBeCloseTo(expected, 14)
})
it('integrates daytime, meal-hour and night rates hour-by-hour and accumulates awake sleepiness', () => {
  const daytimeHour = settleVitals(createVitals(local(10)), local(11))
  expect(daytimeHour.current.hunger).toBeCloseTo(0.3905625, 14)
  expect(daytimeHour.current.thirst).toBeCloseTo(0.292, 14)
  const meal = settleVitals(createVitals(local(11)), local(12))
  expect(meal.current.hunger).toBeCloseTo(0.40273125, 14)
  const threeHours = settleVitals(createVitals(local(10)), local(13))
  expect(threeHours.current.thirst).toBeCloseTo(0.376, 14)
  expect(threeHours.current.sleepiness).toBeCloseTo(0.326, 14)
  const night = settleVitals(createVitals(local(23)), local(23) + HOUR)
  expect(night.current.hunger).toBeCloseTo(0.360140625, 14)
  expect(night.current.thirst).toBeCloseTo(0.2626, 14)

  // Overnight 02:00 -> 07:30 integrates nighttime hours quietly instead of multiplying 5.5h by 07:00 1.3x rate
  const overnightStart = createCircadianVitals(new Date(2026, 10, 13, 2, 0, 0).getTime())
  const morningWake = settleVitals(overnightStart, new Date(2026, 10, 13, 7, 30, 0).getTime())
  expect(morningWake.current.hunger).toBeLessThan(0.50)
  expect(morningWake.current.thirst).toBeLessThan(0.31)
})
it('adapts the night target into evening sleepiness and morning recovery without automatic sleep', () => {
  const state = createVitals(local(18))
  const afternoon = settleVitals(state, local(20)).current.sleepiness
  const evening = settleVitals(state, local(23)).current.sleepiness
  const overnight = settleVitals(state, local(23) + 7 * HOUR).current.sleepiness
  const morning = settleVitals(state, local(23) + 10 * HOUR).current.sleepiness
  expect(evening).toBeGreaterThan(afternoon)
  expect(overnight).toBeGreaterThan(evening)
  expect(morning).toBeLessThan(overnight)
})
it('caps high values and follows the daily circadian anchors after long idle', () => {
  const state = createVitals(local(10)); state.current = { hunger: 1, thirst: 1, sleepiness: 1 }
  expect(settleVitals(state, local(10) + 6 * HOUR).current.hunger).toBe(1)
  expect(settleVitals(state, local(10) + 6 * HOUR).current.thirst).toBe(1)
  const result = settleVitals(state, local(10) + 24 * HOUR)
  expect(result.current.hunger).toBeGreaterThan(0.25)
  expect(result.current.hunger).toBeLessThan(0.6)
  expect(result.current.thirst).toBeGreaterThan(0.18)
  expect(result.current.thirst).toBeLessThan(0.35)
  expect(result.hints).not.toContain('嘴里有点干')
  // 长时间空闲后仍随昼夜节律变化：晚餐前（18:30）的饥饿高于晚餐后（20:30），而不是冻结在固定基线。
  const beforeDinner = settleVitals(state, local(10) + 24 * HOUR + 8.5 * HOUR)
  const afterDinner = settleVitals(state, local(10) + 24 * HOUR + 10.5 * HOUR)
  expect(beforeDinner.current.hunger).toBeGreaterThan(afterDinner.current.hunger)
  for (const value of Object.values(result.current)) expect(value).toBeGreaterThanOrEqual(0)
})
it('keeps reads pure and uses the [now - 24h, now] window for circadian rhythm after long offline', () => {
  const state = createVitals(local(10)), before = structuredClone(state)
  const day = settleVitals(state, state.updatedAt + 24 * HOUR)
  expect(settleVitals(state, state.updatedAt + 48 * HOUR)).toEqual(day)
  expect(settleVitals(state, state.updatedAt - HOUR).current).toEqual(state.current)
  settleVitals(state, state.updatedAt + HOUR)
  expect(state).toEqual(before)
  expect(day.updatedAt).toBe(state.updatedAt)
  expect(day.lastSource).toBeNull()

  // Offline 48h+ ending at 03:00 AM settles the [now - 24h, now] window at 03:00 AM night rhythm instead of 10:00 AM daytime.
  const atThreeAm = new Date(2026, 10, 15, 3, 0, 0, 0).getTime()
  const night = settleVitals(state, atThreeAm)
  expect(atThreeAm - state.updatedAt).toBeGreaterThan(48 * HOUR)
  expect(night.current.sleepiness).toBeGreaterThan(0.7)
  expect(night.hints).toContain('太困了')
  expect(night.current.sleepiness).toBeGreaterThan(day.current.sleepiness)
})
it.each([['ate', 'hunger', 0.58], ['drank', 'thirst', 0.25], ['slept', 'sleepiness', 0.45], ['stayed_up', 'sleepiness', 0.85]] as const)('applies the exact explicit %s event without changing other axes or event time', (event, dimension, expected) => {
  const state = createVitals(123); state.current = { hunger: 0.8, thirst: 0.8, sleepiness: 0.8 }
  const before = structuredClone(state), result = applyVitalsEvent(state, event)
  expect(result.current[dimension]).toBeCloseTo(expected, 14)
  for (const key of ['hunger', 'thirst', 'sleepiness'] as const) if (key !== dimension) expect(result.current[key]).toBe(0.8)
  expect(state).toEqual(before)
  expect(result.updatedAt).toBe(123)
  expect(result.lastSource).toBeNull()
})
it('accepts finite bounded deltas and clamps event results to the simulated range', () => {
  const state = createVitals(123)
  expect(applyVitalsEvent(state, 'ate', { hunger: -0.25, thirst: 0.25 }).current).toEqual({ hunger: 0, thirst: 0.5, sleepiness: 0.2 })
  state.current.sleepiness = 1
  expect(applyVitalsEvent(state, 'stayed_up', { sleepiness: 0.25 }).current.sleepiness).toBe(1)
})
it.each([NaN, Infinity, -Infinity, 0.25001, -0.25001])('rejects the invalid physiological delta %s before changing input', (value) => {
  const state = createVitals(123), before = structuredClone(state)
  expect(() => applyVitalsEvent(state, 'ate', { hunger: value })).toThrow(/invalid vitals delta/)
  expect(state).toEqual(before)
})
it('rejects unknown event and dimension input at the explicit event entry', () => {
  const state = createVitals(123)
  // @ts-expect-error Tool/durable JSON cannot extend the event enum.
  expect(() => applyVitalsEvent(state, '我有糖尿病')).toThrow(/invalid vitals event/)
  // @ts-expect-error Tool JSON cannot turn user facts into a physiological dimension.
  expect(() => applyVitalsEvent(state, 'ate', { health: '我有糖尿病' })).toThrow(/invalid vitals delta/)
  // @ts-expect-error JSON null is rejected rather than defaulted.
  expect(() => applyVitalsEvent(state, 'ate', null)).toThrow(/invalid vitals delta/)
})
it.each([
  [0.5, 0.30, 0.48, []],
  [0.5, 0.30, 0.49, ['有点犯困']],
  [0.5, 0.30, 0.70, ['有点犯困']],
  [0.51, 0.31, 0.71, ['有点饿', '嘴里有点干', '太困了']],
  [0.71, 0.46, 0, ['饿得慌', '嗓子有点干，想喝口水']],
  [0, 0.63, 0, ['有点渴，想喝点凉的']],
  [0, 0.83, 0, ['渴得厉害，嗓子发干']],
] as const)('copies strict adjective thresholds for %s/%s/%s with bounded descriptions', (hunger, thirst, sleepiness, expected) => {
  const state = createVitals(local(10)); state.current = { hunger, thirst, sleepiness }
  const snapshot = settleVitals(state, state.updatedAt)
  expect(snapshot.hints).toEqual(expected)
  expect(snapshot.hints.length).toBeLessThanOrEqual(3)
  expect(snapshot.label.length).toBeLessThanOrEqual(40)
  expect(snapshot.label).not.toMatch(/缩短|拒绝|走神|句子更短/)
  expect(snapshot.simulated).toBe(true)
})
it('initializes circadian vitals smoothly across 10:00, midnight, deep night, and custom schedules', () => {
  expect(createCircadianVitals(local(10)).current).toEqual({ hunger: 0.35, thirst: 0.25, sleepiness: 0.20 })

  const midnight = createCircadianVitals(local(0))
  expect(midnight.current.sleepiness).toBeGreaterThanOrEqual(0.78)
  expect(midnight.current.thirst).toBeLessThanOrEqual(0.24)
  expect(settleVitals(midnight, midnight.updatedAt).hints).toEqual(['太困了'])

  const deepNight = createCircadianVitals(new Date(2026, 10, 12, 2, 0, 0).getTime())
  expect(deepNight.current.sleepiness).toBeGreaterThanOrEqual(0.86)
  expect(deepNight.current.thirst).toBeLessThanOrEqual(0.24)

  // Early schedule { wakeHour: 7, sleepHour: 23 } shifts reference 10:00 baseline to 08:00 local
  expect(createCircadianVitals(local(8), { wakeHour: 7, sleepHour: 23 }).current)
    .toEqual({ hunger: 0.35, thirst: 0.25, sleepiness: 0.20 })
  expect(createCircadianVitals(local(22), { wakeHour: 7, sleepHour: 23 }).current.sleepiness)
    .toBeGreaterThanOrEqual(0.78)
})
it('keeps physiological events independent of the unchanged mood half-life', () => {
  const now = local(10), mood = applyMoodEvent(createMood(now), { deltas: { energy: 0.5 }, reason: '完成任务' }, now)
  const before = structuredClone(mood), state = createVitals(now)
  applyVitalsEvent(state, 'stayed_up', { hunger: 0.25, sleepiness: 0.25 })
  settleVitals(state, now + 6 * HOUR)
  expect(mood).toEqual(before)
  expect(mood.current.energy).toBe(1)
  expect(decayMood(mood, now + 6 * HOUR).current.energy).toBeCloseTo(0.75, 14)
})

it('prevents 11h daytime 0% freeze, bedtime reverse energy jump, deep-night 0% pin, and aligns sleepiness circadianly after 6h idle', () => {
  // 1. Daytime saturated sleepiness (= 1.0) relaxes off 1.0 within 1h instead of freezing at 0% energy for 11h
  const tiredMorning = createVitals(local(10))
  tiredMorning.current.sleepiness = 1.0
  const after1h = settleVitals(tiredMorning, local(11)).current.sleepiness
  const after6h = settleVitals(tiredMorning, local(16)).current.sleepiness
  const after9h = settleVitals(tiredMorning, local(19)).current.sleepiness
  expect(after1h).toBeLessThan(1.0)
  expect(after6h).toBeLessThan(0.95)
  expect(after9h).toBeLessThan(0.70)

  // Passive daytime accumulation starting near saturation caps at 0.92 (never hits 0% energy)
  const drowsyMorning = createVitals(local(10))
  drowsyMorning.current.sleepiness = 0.85
  for (let offset = 1; offset <= 6; offset++) {
    expect(settleVitals(drowsyMorning, local(10) + offset * HOUR).current.sleepiness).toBeLessThanOrEqual(0.92)
  }

  // 2. Bedtime wind-down under { wakeHour: 8, sleepHour: 23 } never jumps energy UP from 15% to ~34%
  const earlySchedule = { wakeHour: 8, sleepHour: 23 }
  const eveningTired = createVitals(local(20))
  eveningTired.current.sleepiness = 0.85
  let prevSleepiness = eveningTired.current.sleepiness
  for (let offset = 1; offset <= 4; offset++) {
    const settled = settleVitals(eveningTired, local(20) + offset * HOUR, earlySchedule).current.sleepiness
    expect(settled).toBeGreaterThanOrEqual(prevSleepiness - 1e-12)
    expect(settled).toBeLessThanOrEqual(0.92)
    prevSleepiness = settled
  }

  // Crossing the 6h idle boundary into pre-sleep evening also never jumps energy upward
  const afternoonTired = createVitals(local(14))
  afternoonTired.current.sleepiness = 0.80
  let prevCrossing = settleVitals(afternoonTired, local(20), earlySchedule).current.sleepiness
  for (let offset = 1; offset <= 4; offset++) {
    const settled = settleVitals(afternoonTired, local(20) + offset * HOUR, earlySchedule).current.sleepiness
    expect(settled).toBeGreaterThanOrEqual(prevCrossing - 1e-12)
    expect(settled).toBeLessThanOrEqual(0.92)
    prevCrossing = settled
  }

  // 3. Deep night (00:00..06:00) never hard-pins sleepiness at 1.0 (0% energy) under default or early schedule
  for (const schedule of [{ wakeHour: 9, sleepHour: 1 }, earlySchedule]) {
    const nightStart = createVitals(local(21))
    nightStart.current.sleepiness = 0.65
    for (let halfHours = 6; halfHours <= 18; halfHours++) {
      const sample = settleVitals(nightStart, local(21) + halfHours * 1_800_000, schedule).current.sleepiness
      expect(sample).toBeLessThanOrEqual(0.92)
    }
  }

  // 4. Long-idle (>6h) sleepiness follows daily circadian anchors (refreshed morning vs drowsy deep night)
  const dayAfter = settleVitals(tiredMorning, local(10) + 24 * HOUR).current.sleepiness
  const deepNightAfter = settleVitals(tiredMorning, local(10) + 39 * HOUR).current.sleepiness
  expect(dayAfter).toBeLessThan(0.45)
  expect(deepNightAfter).toBeGreaterThan(0.65)
  expect(deepNightAfter).toBeLessThanOrEqual(0.92)
})
