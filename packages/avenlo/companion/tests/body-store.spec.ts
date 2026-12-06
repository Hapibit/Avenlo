import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { HomeBodyStore } from '../src/body-store.ts'
import { HomeLifeStore } from '../src/life-store.ts'
import { CompanionStore } from '../src/store.ts'
import type { BodyUpdate } from '../src/body-state.ts'

const roots: string[] = []
const canonical = { hunger: 0.35, thirst: 0.25, sleepiness: 0.20 }
const day = '2026-11-13', month = '2026-11'
const now = new Date(2026, 10, 13, 10).getTime()
const signal = () => new AbortController().signal
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-body-store-')); roots.push(root)
  return { root, store: await HomeBodyStore.open(root) }
}
afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-body-store-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  }
})

it('reads missing files without writing and persists settings across reopen', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const { root, store } = await fixture()
  expect(await readdir(root)).toEqual([])
  expect(store.overview(month, day, canonical).config.cycleStart).toBe('')
  expect(await readdir(root)).toEqual([])
  await store.update({ enabled: false, cycleStart: '2026-11-02', cycleDays: 30, periodDays: 4, jitter: -2, intimacy: 400, note: '按原文保存', extraPrompt: '今日', alwaysPrompt: '始终保留' }, signal())
  await store.idle()
  const reopened = await HomeBodyStore.open(root)
  expect(reopened.overview(month, day, canonical).config).toEqual({ enabled: false, cycleStart: '2026-11-02', cycleDays: 30, periodDays: 4, jitter: -2, intimacy: 400, note: '按原文保存', extraPrompt: '今日', alwaysPrompt: '始终保留' })
  expect(await readdir(root)).toEqual(['body.json'])
})

it('reads the companion body after HomeLifeStore saves fractional wake and midnight sleep', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const { root } = await fixture(), life = await HomeLifeStore.open(root)
  await life.apply({ kind: 'schedule', wakeHour: 8.5, sleepHour: 24, note: '正常作息' }, { human: true }, signal())
  expect(life.overview(day).schedule).toMatchObject({ wakeHour: 8.5, sleepHour: 24 })
  const companion = await CompanionStore.open(join(root, 'persona.json'))
  expect(companion.lifeOverview(day).schedule).toMatchObject({ wakeHour: 8.5, sleepHour: 24 })
  expect(companion.bodyOverview(month, day)).toMatchObject({ day, month, simulated: true })
  await companion.applyLife({ kind: 'schedule', wakeHour: 8.5, sleepHour: 23.5, note: '半点入睡' }, { human: true }, signal())
  expect(companion.lifeOverview(day).schedule).toMatchObject({ wakeHour: 8.5, sleepHour: 23.5 })
  expect(companion.bodyOverview(month, day)).toMatchObject({ day, month, simulated: true })
  await expect(companion.actBody('comfort', day, signal())).resolves.toMatchObject({
    action: 'comfort',
    moodLabelBefore: '平静',
    moodLabelAfter: '暖洋洋',
    intimacyDelta: 2,
    saturated: false,
  })
  const reopened = await CompanionStore.open(join(root, 'persona.json'))
  expect(reopened.bodyOverview(month, day)).toMatchObject({ day, month, simulated: true })
})

it('rejects invalid settings without silently truncating text or changing committed data', async () => {
  const { root, store } = await fixture()
  await store.update({ note: '保留' }, signal())
  const before = await readFile(join(root, 'body.json'), 'utf8')
  for (const patch of [
    { cycleDays: 19 }, { cycleDays: 45.5 }, { periodDays: 11 }, { jitter: 3 }, { intimacy: 401 },
    { cycleStart: '2026-02-30' }, { note: '长'.repeat(121) }, { extraPrompt: '长'.repeat(501) },
    { alwaysPrompt: '长'.repeat(1501) }, { enabled: 'true' }, { symptoms: ['虚构'] },
  ]) await expect(store.update(patch as BodyUpdate, signal())).rejects.toThrow()
  expect(await readFile(join(root, 'body.json'), 'utf8')).toBe(before)
  expect(store.overview(month, day, canonical).config.note).toBe('保留')
})

it('rejects corrupt body and physiology documents without replacing them', async () => {
  const { root } = await fixture()
  const bodyPath = join(root, 'body.json'), physiologyPath = join(root, 'physiology.json')
  for (const damaged of ['{invalid', '{"cycleStart":"2026-02-30"}', '{"jitter":99}']) {
    await writeFile(bodyPath, damaged)
    await expect(HomeBodyStore.open(root)).rejects.toThrow()
    expect(await readFile(bodyPath, 'utf8')).toBe(damaged)
  }
  await writeFile(bodyPath, '{}')
  for (const damaged of ['{invalid', '{"dopamine":"high"}', '{"dopamine":2}', '{"hunger":0.2}', '{"version":1,"dopamine":0.5}']) {
    await writeFile(physiologyPath, damaged)
    await expect(HomeBodyStore.open(root)).rejects.toThrow()
    expect(await readFile(physiologyPath, 'utf8')).toBe(damaged)
  }
})

it('writes only independent physiology when actions occur and does not copy canonical values', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const { root, store } = await fixture()
  const vitalsPath = join(root, 'vitals.json'), original = '{"owner":"canonical"}\n'
  await writeFile(vitalsPath, original)
  await store.act('annoy', signal(), canonical)
  const before = store.overview(month, day, canonical)
  expect(before.state.find(value => value.key === 'anger')!.value).toBeGreaterThan(0)
  await store.act('comfort', signal(), canonical)
  expect(store.overview(month, day, canonical).state.find(value => value.key === 'anger')!.value).toBeLessThan(before.state.find(value => value.key === 'anger')!.value)
  const written: unknown = JSON.parse(await readFile(join(root, 'physiology.json'), 'utf8'))
  expect(written).not.toHaveProperty('hunger'); expect(written).not.toHaveProperty('thirst'); expect(written).not.toHaveProperty('sleepiness'); expect(written).not.toHaveProperty('adenosine')
  expect(await readFile(vitalsPath, 'utf8')).toBe(original)
  const reopened = await HomeBodyStore.open(root)
  expect(reopened.overview(month, day, canonical)).toEqual(store.overview(month, day, canonical))
})

it('merges concurrent setting writes from separate instances under the same file lock', async () => {
  const { root, store } = await fixture(), other = await HomeBodyStore.open(root)
  await Promise.all([store.update({ note: '第一项' }, signal()), other.update({ intimacy: 77 }, signal())])
  const reopened = await HomeBodyStore.open(root)
  expect(reopened.overview(month, day, canonical).config).toMatchObject({ note: '第一项', intimacy: 77 })
})

it('cancels before acquiring a busy file lock without publishing a change', async () => {
  const { root, store } = await fixture(), path = join(root, 'body.json')
  await store.update({ note: '原值' }, signal())
  const before = await readFile(path, 'utf8')
  let release!: () => void, ready!: () => void
  const held = new Promise<void>((resolve) => { release = resolve }), acquired = new Promise<void>((resolve) => { ready = resolve })
  const holder = withFileLock(path, async () => { ready(); await held })
  await acquired
  const controller = new AbortController(), pending = store.update({ note: '不可提交' }, controller.signal)
  controller.abort()
  await expect(pending).rejects.toBeDefined()
  release(); await holder; await store.idle()
  expect(await readFile(path, 'utf8')).toBe(before)
  expect(store.overview(month, day, canonical).config.note).toBe('原值')
})

it('persists an explicit reroll only after a start date is configured', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const { root, store } = await fixture()
  await expect(store.act('reroll', signal())).rejects.toThrow(/cycle/u)
  expect(await readdir(root)).toEqual([])
  await store.update({ cycleStart: '2026-11-02' }, signal())
  await store.act('reroll', signal())
  const view = store.overview(month, day, canonical), reopened = await HomeBodyStore.open(root)
  expect(view.symptoms.length).toBeGreaterThanOrEqual(2); expect(view.symptoms.length).toBeLessThanOrEqual(4)
  expect(reopened.overview(month, day, canonical)).toEqual(view)
})

it('retains maximum-length text and existing original fields without truncation', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const { root, store } = await fixture()
  await writeFile(join(root, 'body.json'), JSON.stringify({ signDate: '2026-11-12', signCount: 2, lastSign: '保留原签名' }))
  const patch = { note: '笔'.repeat(120), extraPrompt: '今'.repeat(500), alwaysPrompt: '常'.repeat(1500), cycleDays: 45, periodDays: 10, jitter: -2, intimacy: 400 }
  await store.update(patch, signal())
  const raw: unknown = JSON.parse(await readFile(join(root, 'body.json'), 'utf8'))
  expect(raw).toMatchObject({ ...patch, signDate: '2026-11-12', signCount: 2, lastSign: '保留原签名' })
  const reopened = await HomeBodyStore.open(root)
  expect(reopened.overview(month, day, canonical).config).toMatchObject(patch)
})

it('settles reads without changing the committed event time or file', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const { root, store } = await fixture()
  await store.act('annoy', signal(), canonical)
  const file = join(root, 'physiology.json'), before = await readFile(file, 'utf8')
  const initial = store.overview(month, day, canonical).state.find(entry => entry.key === 'anger')!.value
  clock.mockReturnValue(now + 6 * 3_600_000)
  const settled = store.overview(month, day, canonical).state.find(entry => entry.key === 'anger')!.value
  expect(settled).toBeLessThan(initial)
  expect(await readFile(file, 'utf8')).toBe(before)
  await store.act('calm', signal(), canonical)
  expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ lastUpdate: now + 6 * 3_600_000 })
})

it('requires canonical physiology for actions that alter neurotransmitters', async () => {
  const { root, store } = await fixture()
  await expect(store.act('comfort', signal())).rejects.toThrow(/canonical/u)
  await expect(store.act('annoy', signal(), { ...canonical, thirst: 1.1 })).rejects.toThrow()
  expect(await readdir(root)).toEqual([])
})

it('captures queued settings and canonical action inputs before callers mutate them', async () => {
  const night = new Date(2026, 10, 13, 23).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(night)
  const { root, store } = await fixture()
  let release!: () => void, ready!: () => void
  const held = new Promise<void>((resolve) => { release = resolve }), acquired = new Promise<void>((resolve) => { ready = resolve })
  const holder = withFileLock(join(root, 'body.json'), async () => { ready(); await held })
  await acquired
  const patch = { note: '提交前的值' }, updating = store.update(patch, signal())
  const vitals = { ...canonical, sleepiness: 0.9 }, schedule = { wakeHour: 7, sleepHour: 23 }
  const acting = store.act('annoy', signal(), vitals, schedule)
  patch.note = '被调用方改写'; vitals.sleepiness = 0.1; schedule.sleepHour = 1
  release(); await holder; await Promise.all([updating, acting])
  expect(store.overview(month, day, { ...canonical, sleepiness: 0.9 }, { wakeHour: 7, sleepHour: 23 }).config.note).toBe('提交前的值')
  const persisted: unknown = JSON.parse(await readFile(join(root, 'physiology.json'), 'utf8'))
  expect(persisted).toMatchObject({ sleeping: true, sleepMode: 'night' })
})

it('projects circadian melatonin and sleepy emotion candidates at midnight without writing physiology.json', async () => {
  const midnight = new Date(2026, 10, 14, 0, 0, 0).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(midnight)
  const { root, store } = await fixture()
  const midnightCanonical = { hunger: 0.44, thirst: 0.22, sleepiness: 0.80 }
  const view = store.overview(month, '2026-11-14', midnightCanonical, { wakeHour: 9, sleepHour: 1 }, midnight)
  const melatonin = view.neurotransmitters.find(entry => entry.key === 'melatonin')?.value ?? 0
  const energy = view.derived.find(entry => entry.key === 'energy')?.value ?? 100
  expect(melatonin).toBeGreaterThanOrEqual(75)
  expect(energy).toBeLessThan(25)
  expect(view.emotionCandidates[0]).toBe('困倦')
  expect(await readdir(root)).toEqual([])
})

it('rolls back physiology.json and in-memory state when comfort body.json lock fails mid-sequence', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const { root, store } = await fixture()
  await store.act('annoy', signal(), canonical)
  const beforeState = store.snapshot()
  const beforePhysiology = await readFile(join(root, 'physiology.json'), 'utf8')
  const beforeOverview = store.overview(month, day, canonical)

  const bodyPath = join(root, 'body.json')
  let release!: () => void, ready!: () => void
  const held = new Promise<void>((resolve) => { release = resolve }), acquired = new Promise<void>((resolve) => { ready = resolve })
  const holder = withFileLock(bodyPath, async () => { ready(); await held })
  await acquired

  const controller = new AbortController()
  const acting = store.act('comfort', controller.signal, canonical)
  // Wait long enough for physiology.json lock/write to reach body.json lock contention
  await new Promise(resolve => setTimeout(resolve, 40))
  controller.abort()
  await expect(acting).rejects.toBeDefined()
  release()
  await holder

  expect(await readFile(join(root, 'physiology.json'), 'utf8')).toBe(beforePhysiology)
  expect(store.snapshot().physiology).toEqual(beforeState.physiology)
  expect(store.overview(month, day, canonical)).toEqual(beforeOverview)
})
