import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { CompanionStore } from '../src/store.ts'

const HOUR = 3_600_000
const roots: string[] = []
const a = SessionId('vitals-root-a'), b = SessionId('vitals-root-b')
const local = (hour: number) => new Date(2026, 10, 12, hour, 0, 0, 0).getTime()
afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-vitals-store-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  }
})
async function fixture(limit?: number) {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-vitals-store-')); roots.push(root)
  const path = join(root, 'persona.json')
  if (limit !== undefined) await writeFile(path, JSON.stringify({ format: 1, persona: {
    name: 'Avenlo', description: '', growthEnabled: true, growth: [],
    style: { length: 'normal', sass: 0, cute: 0, action: 0, swearLevel: 'off', swearWords: [], filler: false, selfMock: false, custom: '' },
  } }))
  return { root, path, store: await CompanionStore.open(path, limit === undefined ? {} : { maxSnapshotBytes: limit }) }
}
async function files(root: string) {
  const values: [string, string | null][] = []
  for (const name of ['persona.json', 'mood.json', 'vitals.json']) {
    try { values.push([name, await readFile(join(root, name), 'utf8')]) }
    catch (error) { if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') values.push([name, null]); else throw error }
  }
  return Object.fromEntries(values)
}
function current(store: CompanionStore) {
  const value = store.snapshot().vitals
  expect(value).toBeDefined()
  return value
}

it('owns a separate default physiology file without adding it to persona or mood', async () => {
  const start = local(10); vi.spyOn(Date, 'now').mockReturnValue(start)
  const { store, root } = await fixture(), value = current(store), saved = await files(root)
  expect(value.simulated).toBe(true); expect(value.updatedAt).toBe(start); expect(value.lastSource).toBeNull()
  expect(value.current).toEqual({ hunger: 0.48, thirst: 0.3, sleepiness: 0.23 })
  expect(JSON.parse(saved['vitals.json']!)).toMatchObject({ format: 1, vitals: { current: value.current, updatedAt: start, lastSource: null } })
  expect(saved['persona.json']).not.toContain('vitals'); expect(saved['mood.json']).not.toContain('vitals')
  value.current.hunger = 1
  expect(current(store).current.hunger).toBe(0.48)
})

it('settles idle physiology lazily across day, night and restart without writing on reads', async () => {
  const start = local(10), clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  const { store, root, path } = await fixture(), initial = current(store), saved = await files(root)
  clock.mockReturnValue(start + 6 * HOUR)
  const day = current(store)
  for (const dimension of ['hunger', 'thirst', 'sleepiness'] as const) expect(day.current[dimension]).toBeGreaterThan(initial.current[dimension])
  clock.mockReturnValue(local(23)); const evening = current(store)
  clock.mockReturnValue(local(27)); const night = current(store)
  clock.mockReturnValue(local(33)); const morning = current(store)
  expect(evening.current.sleepiness).toBeGreaterThan(day.current.sleepiness)
  expect(morning.current.sleepiness).toBeLessThan(night.current.sleepiness)
  expect(morning.updatedAt).toBe(start); expect(morning.lastSource).toBeNull()
  expect(await files(root)).toEqual(saved)
  const reopened = await CompanionStore.open(path)
  expect(current(reopened)).toEqual(morning)
  clock.mockReturnValue(start + 24 * HOUR); const capped = current(reopened)
  clock.mockReturnValue(start + 48 * HOUR); expect(current(reopened)).toEqual(capped)
  expect(capped.current.hunger).toBeCloseTo(0.42, 2); expect(capped.current.thirst).toBeCloseTo(0.25, 2)
  expect(capped.hints).not.toContain('嘴里有点干')
  clock.mockReturnValue(new Date(2026, 10, 15, 3, 0, 0, 0).getTime())
  const lateNight = current(reopened)
  expect(lateNight.current.sleepiness).toBeGreaterThan(0.7)
  expect(lateNight.hints).toContain('太困了')
})

it('reads latest physiology before concurrent root events and shares the durable event counter', async () => {
  const start = local(10); vi.spyOn(Date, 'now').mockReturnValue(start)
  const { store, root, path } = await fixture(); current(store)
  await store.attachSession(a); await store.attachSession(b)
  await store.setMood(a, { label: '振奋', deltas: { energy: 0.5 }, reason: '完成任务' })
  const mood = await readFile(join(root, 'mood.json'), 'utf8'), persona = await readFile(path, 'utf8')
  await writeFile(join(root, 'vitals.json'), JSON.stringify({ format: 1, vitals: { current: { hunger: 0.9, thirst: 0.9, sleepiness: 0.9 }, updatedAt: start, lastSource: { sessionId: a, eventNo: 40 } } }))
  await Promise.all([store.setVitals(a, { event: 'ate' }), store.setVitals(b, { event: 'drank' })])
  const value = current(store)
  expect(value.current.hunger).toBeCloseTo(0.68); expect(value.current.thirst).toBeCloseTo(0.35)
  expect(value.lastSource).toEqual({ sessionId: b, eventNo: 42 })
  expect(store.snapshot(a).vitals).toEqual(store.snapshot(b).vitals)
  expect(await readFile(join(root, 'mood.json'), 'utf8')).toBe(mood); expect(await readFile(path, 'utf8')).toBe(persona)
  const physiology = await readFile(join(root, 'vitals.json'), 'utf8')
  await store.setMood(a, { deltas: { warmth: 0.1 }, reason: '普通互动' })
  expect(store.snapshot().mood.lastSource?.eventNo).toBe(43)
  expect(await readFile(join(root, 'vitals.json'), 'utf8')).toBe(physiology)
  const reopened = await CompanionStore.open(path)
  expect(current(reopened)).toEqual(current(store))
})

it('keeps mood energy independent while explicit physiology events use the copied changes', async () => {
  const start = local(10), clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  const { store, root } = await fixture(); current(store); await store.attachSession(a)
  await store.setMood(a, { label: '振奋', deltas: { energy: 0.5 }, reason: '任务完成' })
  await writeFile(join(root, 'vitals.json'), JSON.stringify({ format: 1, vitals: { current: { hunger: 0.95, thirst: 0.95, sleepiness: 0.95 }, updatedAt: start, lastSource: null } }))
  await store.setVitals(a, { event: 'stayed_up' })
  expect(current(store).current.sleepiness).toBe(1); expect(store.snapshot().mood.current.energy).toBe(1)
  await store.setVitals(a, { event: 'slept' })
  expect(current(store).current.sleepiness).toBeCloseTo(0.65)
  clock.mockReturnValue(start + 6 * HOUR)
  expect(store.snapshot().mood.current.energy).toBeCloseTo(0.75)
  expect(store.snapshot().mood.updatedAt).toBe(start)
  expect(current(store).updatedAt).toBe(start)
  await store.detachSession(a)
  expect(current(store).lastSource?.sessionId).toBe(a)
})

it('rejects unattached, invalid and pre-cancelled physiology writes without changing any file', async () => {
  const { store, root } = await fixture(); current(store)
  const before = await files(root)
  await expect(store.setVitals(a, { event: 'ate' })).rejects.toThrow('companion: root Session is not attached')
  await store.attachSession(a)
  for (const change of [{ event: '我有糖尿病' }, { event: 'ate', health: '我有糖尿病' }, { event: 'ate', delta: { hunger: 1 } }, { event: 'ate', delta: { sleepiness: Number.NaN } }]) {
    await expect(Reflect.apply(store.setVitals.bind(store), undefined, [a, change])).rejects.toThrow(/companion/)
  }
  const controller = new AbortController(); controller.abort()
  await expect(store.setVitals(a, { event: 'ate' }, controller.signal)).rejects.toBeDefined()
  await expect(store.updatePersona({ name: '不应保存' }, controller.signal)).rejects.toBeDefined()
  await expect(store.setMood(a, { reason: '不应保存' }, controller.signal)).rejects.toBeDefined()
  expect(await files(root)).toEqual(before)
})

it('validates damaged physiology and supplies fixed defaults for missing dimensions', async () => {
  const start = local(10); vi.spyOn(Date, 'now').mockReturnValue(start)
  const { store, root, path } = await fixture(); current(store)
  await writeFile(join(root, 'vitals.json'), JSON.stringify({ format: 1, vitals: { current: { hunger: 0.4 }, updatedAt: start } }))
  const partial = await CompanionStore.open(path)
  expect(current(partial).current).toEqual({ hunger: 0.4, thirst: 0.25, sleepiness: 0.2 })
  for (const document of ['{invalid', JSON.stringify({ format: 2 }), JSON.stringify({ format: 1, vitals: { current: { hunger: 'hungry' } } }), JSON.stringify({ format: 1, vitals: { current: { hunger: 2 } } })]) {
    await writeFile(join(root, 'vitals.json'), document)
    await expect(CompanionStore.open(path)).rejects.toThrow()
    expect(await readFile(join(root, 'vitals.json'), 'utf8')).toBe(document)
  }
})

it('reserves the complete physiology projection at a 1200-byte budget before any commit', async () => {
  const start = local(13), clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  const { store, root } = await fixture(1200); current(store); await store.attachSession(a)
  const before = await files(root)
  await expect(store.updatePersona({ description: 'x'.repeat(900) })).rejects.toThrow(/complete domain/)
  await expect(store.setMood(a, { label: 'x'.repeat(129), reason: '过长' })).rejects.toThrow()
  expect(await files(root)).toEqual(before)
  let low = 0, high = 900
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    try { store.previewPersona({ description: 'x'.repeat(mid) }); low = mid }
    catch { high = mid - 1 }
  }
  await store.updatePersona({ description: 'x'.repeat(low) })
  const persisted = await files(root)
  for (let hours = 0; hours <= 24; hours++) {
    clock.mockReturnValue(start + hours * HOUR)
    const snapshot = store.snapshot()
    expect(Buffer.byteLength(JSON.stringify({ domain: 'avenlo-companion', scope: { kind: 'global' }, value: snapshot })), `hour ${hours}`).toBeLessThanOrEqual(1200)
  }
  expect(await files(root)).toEqual(persisted)
  expect(dirname(join(root, 'vitals.json'))).toBe(root)
})

it('triggers hangry state after sustained hunger and restores glucose and hormones when fed via ate', async () => {
  const start = local(10), clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  const { store, path, root } = await fixture()
  await store.attachSession(a)
  await store.setVitals(a, { event: 'stayed_up', delta: { hunger: 0.25 } })
  await store.setVitals(a, { event: 'stayed_up', delta: { hunger: 0.25 } })
  clock.mockReturnValue(start + 6 * HOUR)

  const hungryBody = store.bodyOverview('2026-11', '2026-11-12')
  expect(hungryBody.physical.glucose).toBeLessThan(0.35)
  expect(hungryBody.emotionCandidates).toContain('饿怒')

  await store.setVitals(a, { event: 'ate' })
  const fedBody = store.bodyOverview('2026-11', '2026-11-12')
  expect(fedBody.physical.glucose).toBeGreaterThan(hungryBody.physical.glucose)
  expect(fedBody.emotionCandidates).not.toContain('饿怒')

  const physiology = JSON.parse(await readFile(join(root, 'physiology.json'), 'utf8')) as {
    ghrelin: number
    leptin: number
    glucose: number
  }
  expect(physiology.glucose).toBeGreaterThan(hungryBody.physical.glucose)
  expect(physiology.leptin).toBeGreaterThan(0.25)
  expect(physiology.ghrelin).toBeLessThan(0.75)

  const reopened = await CompanionStore.open(path)
  expect(reopened.bodyOverview('2026-11', '2026-11-12').physical.glucose).toBeCloseTo(fedBody.physical.glucose, 10)
})

it('seeds circadian vitals at midnight, migrates untouched legacy nighttime vitals once, and threads now to bodyOverview', async () => {
  const midnight = new Date(2026, 10, 13, 0, 0, 0).getTime()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(midnight)
  const { store, root, path } = await fixture()
  const snap = current(store)
  expect(snap?.current.sleepiness).toBeGreaterThanOrEqual(0.78)
  expect(snap?.current.thirst).toBeLessThanOrEqual(0.24)
  expect(snap?.hints).toEqual(['太困了'])

  const bodyAtMidnight = store.bodyOverview('2026-11', '2026-11-13', midnight)
  expect(bodyAtMidnight.neurotransmitters.find(item => item.key === 'melatonin')?.value).toBeGreaterThanOrEqual(75)
  expect(bodyAtMidnight.emotionCandidates[0]).toBe('困倦')

  // Simulate untouched legacy nighttime vitals.json ({ 0.35, 0.25, 0.20 }, lastSource: null) -> migrated once on open
  await writeFile(
    join(root, 'vitals.json'),
    JSON.stringify({
      format: 1,
      vitals: { current: { hunger: 0.35, thirst: 0.25, sleepiness: 0.20 }, updatedAt: midnight, lastSource: null },
    }),
  )
  const migrated = await CompanionStore.open(path)
  expect(current(migrated)?.current.sleepiness).toBeGreaterThanOrEqual(0.78)

  // ambientNow propagates explicit now to bodyOverview/snapshot even when Date.now() is daytime
  clock.mockReturnValue(local(12))
  const twoAm = new Date(2026, 10, 13, 2, 0, 0).getTime()
  const ambientDeepNight = migrated.ambientNow(undefined, twoAm)
  expect(ambientDeepNight.simulated).toBe(true)
  expect(ambientDeepNight.resting).toBe('sleep')
})
