import { describe, expect, it } from 'vitest'
import { collectBodyMetricDeltas } from '../src/body-action-transition.ts'
import {
  applyBodyMeal,
  applyBodyStateAction,
  builtinBodyState,
  circadianBodyPhysiology,
  initialBodyState,
  projectBodyState,
  settlePhysiology,
  validateBodyInputs,
} from '../src/body-state.ts'

const canonical = { hunger: 0.35, thirst: 0.25, sleepiness: 0.20 }
const local = (day: number, hour: number) => new Date(2026, 10, day, hour).getTime()
const metric = (values: { key: string; value: number }[], key: string) => values.find(value => value.key === key)?.value

describe('ported home body projection', () => {
  it('shows the reference defaults without inventing a cycle or changing its input', () => {
    const now = local(13, 10), state = initialBodyState(now), before = structuredClone(state)
    const view = projectBodyState(state, '2026-11', '2026-11-13', canonical, now)
    expect(state).toEqual(before)
    expect(view.simulated).toBe(true)
    expect(view.config).toMatchObject({ enabled: true, cycleStart: '', cycleDays: 28, periodDays: 5, jitter: 0, intimacy: 0 })
    expect(view.hormones).toBeNull(); expect(view.forecast).toBeNull(); expect(view.phase).toBeNull()
    expect(view.calendar.every(cell => cell.phase === null)).toBe(true)
    expect(view.physical).toMatchObject({ ...canonical, coreTemp: 36.6, sleeping: false, sleepMode: '' })
    expect(Object.fromEntries(view.neurotransmitters.map(({ key, value }) => [key, value]))).toEqual({
      dopamine: 50, oxytocin: 45, cortisol: 20, serotonin: 65, noradrenaline: 45,
      endorphin: 45, vasopressin: 30, melatonin: 0, adrenaline: 5, acetylcholine: 45,
    })
    expect(metric(view.derived, 'energy')).toBe(64)
    expect(metric(view.derived, 'valence')).toBe(51)
    expect(metric(view.derived, 'irritability')).toBe(8)
  })

  it('uses the shared jittered cycle in a month that crosses its next start', () => {
    const now = local(27, 10), state = initialBodyState(now)
    state.config = { ...state.config, cycleStart: '2026-11-02', jitter: 2 }
    const view = projectBodyState(state, '2026-12', '2026-11-27', canonical, now)
    expect(view.forecast).toMatchObject({ cycleDay: 26, cycleDays: 30, nextStart: '2026-12-02' })
    expect(view.phase).toBe('luteal'); expect(view.physical.coreTemp).toBe(37)
    expect(view.calendar[1]).toMatchObject({ date: '2026-12-02', day: 1, phase: 'period', predicted: true })
    expect(view.symptoms.length).toBeGreaterThanOrEqual(2)
    expect(view.symptoms.length).toBeLessThanOrEqual(4)
  })

  it('uses only the current canonical values in affect and sleep thresholds', () => {
    const night = local(13, 23), state = initialBodyState(night)
    const low = projectBodyState(state, '2026-11', '2026-11-13', canonical, night, { sleepHour: 23, wakeHour: 7 })
    const high = projectBodyState(state, '2026-11', '2026-11-13', { hunger: 0.9, thirst: 0.9, sleepiness: 0.9 }, night, { sleepHour: 23, wakeHour: 7 })
    expect(low.physical.sleeping).toBe(false)
    expect(high.physical).toMatchObject({ hunger: 0.9, thirst: 0.9, sleepiness: 0.9, sleeping: true, sleepMode: 'night' })
    expect(metric(high.derived, 'energy')).toBeLessThan(metric(low.derived, 'energy')!)
    expect(metric(high.derived, 'irritability')).toBeGreaterThan(metric(low.derived, 'irritability')!)
    const afternoon = local(13, 14)
    expect(projectBodyState(initialBodyState(afternoon), '2026-11', '2026-11-13', { ...canonical, sleepiness: 0.7 }, afternoon).physical.sleepMode).toBe('nap')
  })

  it('honors half-hour sleep and wake boundaries, including 24 as midnight', () => {
    const at = (hour: number, minute: number) => new Date(2026, 10, 13, hour, minute).getTime()
    const asleep = (hour: number, minute: number, sleepHour: number, wakeHour: number) => {
      const now = at(hour, minute), state = initialBodyState(now)
      return projectBodyState(state, '2026-11', '2026-11-13', { ...canonical, sleepiness: 0.9 }, now, { sleepHour, wakeHour }).physical.sleeping
    }
    expect(asleep(23, 59, 24, 8.5)).toBe(false)
    expect(asleep(0, 0, 24, 8.5)).toBe(true)
    expect(asleep(8, 29, 24, 8.5)).toBe(true)
    expect(asleep(8, 30, 24, 8.5)).toBe(false)
    expect(asleep(23, 29, 23.5, 8.5)).toBe(false)
    expect(asleep(23, 30, 23.5, 8.5)).toBe(true)
    expect(asleep(0, 0, 23.5, 0)).toBe(false)
    expect(asleep(0, 0, 0, 8.5)).toBe(true)
    expect(asleep(0, 0, 0, 0)).toBe(false)
    expect(asleep(0, 0, 24, 0)).toBe(false)

    const before = at(8, 29), sleeping = initialBodyState(before)
    sleeping.physiology.sleeping = true; sleeping.physiology.sleepMode = 'night'; sleeping.physiology.sleepSince = at(0, 0)
    expect(projectBodyState(sleeping, '2026-11', '2026-11-13', canonical, before, { sleepHour: 24, wakeHour: 8.5 }).physical.sleeping).toBe(true)
    expect(projectBodyState(sleeping, '2026-11', '2026-11-13', canonical, at(8, 30), { sleepHour: 24, wakeHour: 8.5 }).physical.sleeping).toBe(false)
  })

  it('accepts the life schedule ranges and rejects out-of-range or non-finite hours', () => {
    for (const schedule of [
      { wakeHour: 0, sleepHour: 0 }, { wakeHour: 0, sleepHour: 24 }, { wakeHour: 23.5, sleepHour: 23.5 },
      { wakeHour: 23.999, sleepHour: 0 }, { wakeHour: 8.5, sleepHour: 24 },
    ]) expect(() =>{  validateBodyInputs(canonical, schedule) }).not.toThrow()
    for (const schedule of [
      { wakeHour: -0.01, sleepHour: 0 }, { wakeHour: 24, sleepHour: 0 }, { wakeHour: Number.NaN, sleepHour: 0 },
      { wakeHour: Number.POSITIVE_INFINITY, sleepHour: 0 }, { wakeHour: 0, sleepHour: -0.01 },
      { wakeHour: 0, sleepHour: 24.01 }, { wakeHour: 0, sleepHour: Number.NaN }, { wakeHour: 0, sleepHour: Number.NEGATIVE_INFINITY },
    ]) expect(() =>{  validateBodyInputs(canonical, schedule) }).toThrow(/schedule/u)
  })

  it('settles independent neurotransmitters and action effects into bounded simulated values', () => {
    const now = local(13, 10), initial = initialBodyState(now)
    const annoyed = applyBodyStateAction(initial, 'annoy', canonical, now)
    const comforted = applyBodyStateAction(annoyed, 'comfort', canonical, now)
    const angryView = projectBodyState(annoyed, '2026-11', '2026-11-13', canonical, now)
    const comfortedView = projectBodyState(comforted, '2026-11', '2026-11-13', canonical, now)
    expect(metric(angryView.state, 'anger')).toBeGreaterThan(0)
    expect(metric(comfortedView.state, 'anger')).toBeLessThan(metric(angryView.state, 'anger')!)
    const later = projectBodyState(annoyed, '2026-11', '2026-11-13', canonical, now + 6 * 3_600_000)
    expect(metric(later.state, 'anger')).toBeLessThan(metric(angryView.state, 'anger')!)
    for (const entry of [...later.neurotransmitters, ...later.derived, ...later.state]) {
      expect(entry.value).toBeGreaterThanOrEqual(0); expect(entry.value).toBeLessThanOrEqual(100)
    }
    expect(initial).toEqual(initialBodyState(now))
  })

  it('uses diminishing-margin comfort/annoy, gradual deep-breath calm, integrates soothe into affect, and polishes labels', () => {
    const now = local(13, 10)
    const initial = initialBodyState(now)
    const baseView = projectBodyState(initial, '2026-11', '2026-11-13', canonical, now)
    expect(baseView.derived.find(entry => entry.key === 'energy')?.label).toBe('活力')
    expect(baseView.derived.find(entry => entry.key === 'valence')?.label).toBe('愉悦度')
    expect(baseView.derived.find(entry => entry.key === 'dominance')?.label).toBe('从容感')

    // Annoy increases anger/resentment with diminishing margin and reduces soothe
    const annoyedOnce = applyBodyStateAction(initial, 'annoy', canonical, now)
    expect(annoyedOnce.physiology.anger).toBeCloseTo(0.44, 6)
    expect(annoyedOnce.physiology.resentment).toBeCloseTo(0.14, 6)
    const annoyedTwice = applyBodyStateAction(annoyedOnce, 'annoy', canonical, now)
    expect(annoyedTwice.physiology.anger).toBeCloseTo(0.44 + 0.36 * 0.56 + 0.08, 6)
    const firstAngerDelta = annoyedOnce.physiology.anger - initial.physiology.anger
    const secondAngerDelta = annoyedTwice.physiology.anger - annoyedOnce.physiology.anger
    expect(secondAngerDelta).toBeLessThan(firstAngerDelta)

    // Calm cools negative states proportionally without resetting straight to 0
    const calmed = applyBodyStateAction(annoyedTwice, 'calm', canonical, now)
    const calmedView = projectBodyState(calmed, '2026-11', '2026-11-13', canonical, now)
    const annoyedTwiceView = projectBodyState(annoyedTwice, '2026-11', '2026-11-13', canonical, now)
    const calmDeltas = collectBodyMetricDeltas(annoyedTwiceView, calmedView)
    expect(calmDeltas.some(entry => entry.label === '精力')).toBe(false)
    const energyDelta = calmDeltas.find(entry => entry.key === 'energy')
    expect(energyDelta?.label).toBe('活力')
    expect(calmed.physiology.anger).toBeCloseTo(annoyedTwice.physiology.anger * 0.35, 6)
    expect(calmed.physiology.anger).toBeGreaterThan(0)
    expect(calmed.physiology.resentment).toBeCloseTo(annoyedTwice.physiology.resentment * 0.65, 6)
    expect(calmed.physiology.cortisol).toBeCloseTo(annoyedTwice.physiology.cortisol * 0.72, 6)

    // Comfort with persistSoothe: false updates physiology/soothe without incrementing intimacy/sootheCount
    const comfortedNoPersist = applyBodyStateAction(annoyedOnce, 'comfort', canonical, now, undefined, { persistSoothe: false })
    expect(comfortedNoPersist.physiology.anger).toBeCloseTo(0.44 * 0.45 - 0.08, 6)
    expect(comfortedNoPersist.physiology.soothe).toBeGreaterThan(0)
    expect(comfortedNoPersist.config.intimacy).toBe(0)
    expect(comfortedNoPersist.config.sootheCount).toBeUndefined()

    // Soothing state boosts valence/clinginess and buffers irritability via affect()
    const calmDistressed = structuredClone(initial)
    calmDistressed.physiology.anger = 0.2
    const withoutSoothe = projectBodyState(calmDistressed, '2026-11', '2026-11-13', canonical, now)
    calmDistressed.physiology.soothe = 0.7
    const withSoothe = projectBodyState(calmDistressed, '2026-11', '2026-11-13', canonical, now)
    expect(metric(withSoothe.derived, 'valence')).toBeGreaterThan(metric(withoutSoothe.derived, 'valence')!)
    expect(metric(withSoothe.derived, 'irritability')).toBeLessThan(metric(withoutSoothe.derived, 'irritability')!)
    expect(metric(withSoothe.derived, 'clinginess')).toBeGreaterThan(metric(withoutSoothe.derived, 'clinginess')!)
  })

  it('evolves ghrelin, leptin and glucose over hungry hours, triggers hangry mood, and recovers on meal', () => {
    const start = local(13, 10)
    const initial = initialBodyState(start)
    const hungryCanonical = { hunger: 0.9, thirst: 0.25, sleepiness: 0.2 }
    const sixHoursLater = start + 6 * 3_600_000

    const hungryPhysiology = settlePhysiology(initial.physiology, hungryCanonical, sixHoursLater)
    expect(hungryPhysiology.ghrelin).toBeGreaterThan(initial.physiology.ghrelin)
    expect(hungryPhysiology.ghrelin).toBeLessThanOrEqual(1)
    expect(hungryPhysiology.leptin).toBeLessThan(initial.physiology.leptin)
    expect(hungryPhysiology.leptin).toBeGreaterThanOrEqual(0)
    expect(hungryPhysiology.glucose).toBeLessThan(initial.physiology.glucose)
    expect(hungryPhysiology.glucose).toBeGreaterThanOrEqual(0)

    const hungryView = projectBodyState(initial, '2026-11', '2026-11-13', hungryCanonical, sixHoursLater)
    expect(hungryView.physical.glucose).toBe(hungryPhysiology.glucose)
    expect(hungryView.emotionCandidates).toContain('饿怒')

    const fedCanonical = { hunger: 0.68, thirst: 0.25, sleepiness: 0.2 }
    const afterMeal = applyBodyMeal(initial, hungryCanonical.hunger, fedCanonical, sixHoursLater)
    expect(afterMeal.physiology.glucose).toBeGreaterThan(hungryPhysiology.glucose)
    expect(afterMeal.physiology.leptin).toBeGreaterThan(hungryPhysiology.leptin)
    expect(afterMeal.physiology.ghrelin).toBeLessThan(hungryPhysiology.ghrelin)
    const fedView = projectBodyState(afterMeal, '2026-11', '2026-11-13', fedCanonical, sixHoursLater)
    expect(fedView.emotionCandidates).not.toContain('饿怒')
  })

  it('decays long-half-life resentment (< 0.3) and stress transmitters across 96 offline hours while keeping circadian state bounded', () => {
    const start = local(13, 10)
    const stressed = initialBodyState(start)
    stressed.physiology = {
      ...stressed.physiology,
      resentment: 1.0,
      anger: 0.95,
      worry: 0.90,
      dread: 0.90,
      cortisol: 0.95,
      crh: 0.85,
      acth: 0.85,
      adrenaline: 0.90,
    }

    const after24h = settlePhysiology(stressed.physiology, canonical, start + 24 * 3_600_000)
    const after96h = settlePhysiology(stressed.physiology, canonical, start + 96 * 3_600_000)

    // 48h half-life: 24h leaves ~0.707, whereas 96h (two half-lives) decays to 0.25 (< 0.3).
    expect(after24h.resentment).toBeCloseTo(Math.SQRT1_2, 3)
    expect(after96h.resentment).toBeCloseTo(0.25, 4)
    expect(after96h.resentment).toBeLessThan(0.3)

    // Residual negative affect and HPA stress transmitters return to baseline instead of stalling.
    expect(after96h.anger).toBeLessThan(0.001)
    expect(after96h.worry).toBeLessThan(0.001)
    expect(after96h.dread).toBeLessThan(0.001)
    expect(after96h.cortisol).toBeLessThan(0.3)
    expect(after96h.crh).toBeLessThan(0.2)
    expect(after96h.acth).toBeLessThan(0.2)
    expect(after96h.adrenaline).toBeLessThan(0.2)

    // Circadian neurotransmitters remain bounded at the same time-of-day baseline.
    expect(after96h.dopamine).toBeCloseTo(after24h.dopamine, 6)
    expect(after96h.melatonin).toBeCloseTo(after24h.melatonin, 6)

    const projected = projectBodyState(stressed, '2026-11', '2026-11-17', canonical, start + 96 * 3_600_000)
    expect(metric(projected.state, 'resentment')).toBe(25)
  })

  it('computes circadian steady-state physiology with high melatonin and sleepy affect at midnight', () => {
    const midnight = new Date(2026, 10, 14, 0, 0, 0).getTime()
    const sleepyCanonical = { hunger: 0.44, thirst: 0.22, sleepiness: 0.80 }
    const eq = circadianBodyPhysiology(sleepyCanonical, midnight)
    expect(eq.melatonin).toBeGreaterThan(0.75)
    expect(eq.noradrenaline).toBeLessThan(0.20)
    const state = { ...initialBodyState(midnight), physiology: eq }
    const view = projectBodyState(state, '2026-11', '2026-11-14', sleepyCanonical, midnight)
    expect(metric(view.neurotransmitters, 'melatonin')).toBeGreaterThanOrEqual(75)
    expect(metric(view.derived, 'energy')).toBeLessThan(25)
    expect(view.emotionCandidates[0]).toBe('困倦')
  })

  it('uses neutral character wording without hardcoded pet name in builtinBodyState.alwaysPrompt', () => {
    const state = builtinBodyState(local(14, 12))
    expect(state.config.alwaysPrompt).toContain('当前角色')
    expect(state.config.alwaysPrompt).not.toContain('大肥鱼')
  })

  it('progresses continuously across daytime hours (09:00-12:00) without flat circadian plateaus', () => {
    const at = (hour: number, minute: number) => new Date(2026, 10, 13, hour, minute).getTime()
    const samples = [
      at(9, 0),
      at(9, 45),
      at(10, 30),
      at(11, 15),
      at(12, 0),
      at(13, 30),
      at(16, 0),
    ].map((ts) => {
      const eq = circadianBodyPhysiology(canonical, ts)
      const view = projectBodyState({ ...initialBodyState(ts), physiology: eq }, '2026-11', '2026-11-13', canonical, ts)
      return {
        na: eq.noradrenaline,
        da: eq.dopamine,
        ser: eq.serotonin,
        energy: metric(view.derived, 'energy')!,
        dominance: metric(view.derived, 'dominance')!,
      }
    })
    // 09:00 -> 09:45 -> 10:30 rises to mid-morning peak; 10:30 -> 11:15 -> 12:00 -> 13:30 dips post-lunch; 16:00 recovers
    expect(samples[1]!.na).toBeGreaterThan(samples[0]!.na)
    expect(samples[2]!.na).toBeGreaterThan(samples[1]!.na)
    expect(samples[3]!.na).toBeLessThan(samples[2]!.na)
    expect(samples[4]!.na).toBeLessThan(samples[3]!.na)
    expect(samples[5]!.na).toBeLessThan(samples[4]!.na)
    expect(samples[6]!.na).toBeGreaterThan(samples[5]!.na)
    expect(samples[2]!.energy).toBeGreaterThan(samples[0]!.energy)
    expect(samples[5]!.energy).toBeLessThan(samples[2]!.energy)
    expect(samples[2]!.dominance).toBeGreaterThan(samples[0]!.dominance)
  })

  it('couples normal daytime vitals continuously into derived affect without deadband cliffs', () => {
    const now = local(13, 10)
    const state = initialBodyState(now)
    const normalDaytime = projectBodyState(state, '2026-11', '2026-11-13', { hunger: 0.46, thirst: 0.27, sleepiness: 0.29 }, now)
    const caredFor = projectBodyState(state, '2026-11', '2026-11-13', { hunger: 0.16, thirst: 0.05, sleepiness: 0.05 }, now)
    expect(metric(caredFor.derived, 'energy')).toBeGreaterThan(metric(normalDaytime.derived, 'energy')!)
    expect(metric(caredFor.derived, 'valence')).toBeGreaterThan(metric(normalDaytime.derived, 'valence')!)
    expect(metric(caredFor.derived, 'dominance')).toBeGreaterThan(metric(normalDaytime.derived, 'dominance')!)
    expect(metric(caredFor.derived, 'irritability')).toBeLessThan(metric(normalDaytime.derived, 'irritability')!)
  })

  it('applies feed, drink, and rest body state actions with bounded physiology effects and treatCount increment', () => {
    const now = local(13, 10)
    const base = initialBodyState(now)
    const fed = applyBodyStateAction(base, 'feed', { hunger: 0.15, thirst: 0.25, sleepiness: 0.20 }, now)
    expect(fed.physiology.glucose).toBeGreaterThan(base.physiology.glucose)
    expect(fed.physiology.leptin).toBeGreaterThan(base.physiology.leptin)
    expect(fed.physiology.endorphin).toBeGreaterThan(base.physiology.endorphin)
    expect(fed.config.treatCount).toBe(1)

    const drunk = applyBodyStateAction(base, 'drink', { hunger: 0.35, thirst: 0.05, sleepiness: 0.20 }, now)
    expect(drunk.physiology.noradrenaline).toBeGreaterThan(base.physiology.noradrenaline)
    expect(drunk.physiology.soothe).toBeGreaterThan(base.physiology.soothe)
    expect(drunk.physiology.vasopressin).toBeLessThan(base.physiology.vasopressin)

    const rested = applyBodyStateAction(base, 'rest', { hunger: 0.35, thirst: 0.25, sleepiness: 0.05 }, now)
    expect(rested.physiology.cortisol).toBeLessThan(base.physiology.cortisol)
    expect(rested.physiology.acetylcholine).toBeGreaterThan(base.physiology.acetylcholine)
    expect(rested.physiology.soothe).toBeGreaterThan(base.physiology.soothe)
  })
})
