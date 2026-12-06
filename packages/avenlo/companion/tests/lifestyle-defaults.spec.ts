import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { HomeLifeStore } from '../src/life-store.ts'
import { HomeBodyStore } from '../src/body-store.ts'
import { cycleDay } from '../src/body.ts'
import { projectLifeForModel } from '../src/context.ts'
import { defaultLifeSettings } from '../src/life.ts'

const roots: string[] = []
const now = new Date(2026, 0, 5, 12).getTime(), day = '2026-01-05'
const signal = () => new AbortController().signal
const canonical = { hunger: 0.3, thirst: 0.2, sleepiness: 0.2 }
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-lifestyle-defaults-'))
  roots.push(root)
  return root
}
afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-lifestyle-defaults-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  }
})

it('keeps direct opens read-only unless initialization is requested', async () => {
  const root = await fixture()
  await HomeLifeStore.open(root)
  await HomeBodyStore.open(root)
  expect(await readdir(root)).toEqual([])
})

it('persists complete simulated defaults once and never rolls the initial plans forward', async () => {
  const root = await fixture(), life = await HomeLifeStore.open(root, now)
  const overview = life.overview(day)
  expect(overview.schedule).toMatchObject({ wakeHour: 8, sleepHour: 23, source: 'builtin-default' })
  expect(overview.schedule.note).not.toBe('')
  for (const plan of [overview.today, overview.tomorrow]) {
    expect(plan).toMatchObject({ source: 'builtin-default' })
    expect(plan!.items.length).toBeGreaterThanOrEqual(8)
    expect(plan!.items.length).toBeLessThanOrEqual(10)
    expect(plan!.items[0]!.start).toBe('00:00')
    expect(plan!.items.at(-1)!.end).toBe('24:00')
    for (let i = 1; i < plan!.items.length; i++) expect(plan!.items[i]!.start).toBe(plan!.items[i - 1]!.end)
  }
  expect(overview.diary).toEqual([])
  expect(overview.reviews).toEqual([])
  const files = ['life-settings.json', 'schedule.json', 'dayplan/2026-01-05.json', 'dayplan/2026-01-06.json']
  const before = await Promise.all(files.map(file => readFile(join(root, file), 'utf8')))
  await HomeLifeStore.open(root, new Date(2026, 0, 8, 12).getTime())
  expect(await Promise.all(files.map(file => readFile(join(root, file), 'utf8')))).toEqual(before)
  expect((await HomeLifeStore.open(root)).overview('2026-01-08').today).toBeNull()
})

it.each([[2026, 0, 5, '2025-12-25'], [2024, 2, 5, '2024-02-23']] as const)(
  'anchors the simulated cycle once across calendar boundaries (%i/%i/%i)', async (year, month, date, start) => {
    const root = await fixture(), at = new Date(year, month, date, 12).getTime()
    const body = await HomeBodyStore.open(root, at)
    const dateKey = `${year}-${String(month + 1).padStart(2, '0')}-${String(date).padStart(2, '0')}`
    const config = body.overview(dateKey.slice(0, 7), dateKey, canonical).config
    expect(config).toMatchObject({ cycleStart: start, cycleDays: 28, periodDays: 5, jitter: 0, extraPrompt: '' })
    expect(cycleDay(config, dateKey)).toBe(12)
    expect(config.note).not.toBe('')
    expect(config.alwaysPrompt).not.toBe('')
    const before = await readFile(join(root, 'body.json'), 'utf8')
    await HomeBodyStore.open(root, at + 10 * 86_400_000)
    expect(await readFile(join(root, 'body.json'), 'utf8')).toBe(before)
    expect(await readdir(root)).toEqual(['body.json'])
  })

it('preserves existing values and explicit clearing rather than reseeding them', async () => {
  const root = await fixture()
  await writeFile(join(root, 'body.json'), JSON.stringify({ cycleStart: '', note: '', alwaysPrompt: '', extraPrompt: '', enabled: false, intimacy: 17 }))
  const bodyBefore = await readFile(join(root, 'body.json'), 'utf8')
  const body = await HomeBodyStore.open(root, now)
  expect(body.overview('2026-01', day, canonical).config).toMatchObject({ cycleStart: '', note: '', alwaysPrompt: '', enabled: false, intimacy: 17 })
  expect(await readFile(join(root, 'body.json'), 'utf8')).toBe(bodyBefore)
  await writeFile(join(root, 'life-settings.json'), JSON.stringify({ ...defaultLifeSettings(), dayplanEnabled: false }))
  const life = await HomeLifeStore.open(root, now)
  expect(life.overview(day).settings.dayplanEnabled).toBe(false)
  expect(life.overview(day).today).toBeNull()
  await expect(readFile(join(root, 'schedule.json'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('recovers partial initialization and serializes competing opens without replacing owner files', async () => {
  const root = await fixture(), original = await HomeLifeStore.open(root)
  await original.apply({ kind: 'schedule', wakeHour: 7, sleepHour: 23, note: '', blocks: [] }, { human: true }, signal())
  const before = await readFile(join(root, 'schedule.json'), 'utf8')
  await mkdir(join(root, 'dayplan'), { recursive: true })
  await original.apply({ kind: 'dayplan', date: day, title: '保留', mood: '', items: [{ start: '00:00', end: '24:00', activity: '休息', location: '', detail: '', with: '' }] }, { human: true }, signal())
  const planBefore = await readFile(join(root, 'dayplan', `${day}.json`), 'utf8')
  await Promise.all(Array.from({ length: 4 }, () => HomeLifeStore.open(root, now)))
  await Promise.all(Array.from({ length: 4 }, () => HomeBodyStore.open(root, now)))
  expect(await readFile(join(root, 'schedule.json'), 'utf8')).toBe(before)
  expect(await readFile(join(root, 'dayplan', `${day}.json`), 'utf8')).toBe(planBefore)
  const life = await HomeLifeStore.open(root)
  expect(life.overview(day).tomorrow).toMatchObject({ date: '2026-01-06', source: 'builtin-default' })
  expect(JSON.parse(await readFile(join(root, 'life-settings.json'), 'utf8'))).toEqual(defaultLifeSettings())
})

it('exposes builtins to roots and permits replacing only builtin defaults without owner approval', async () => {
  const root = await fixture(), life = await HomeLifeStore.open(root, now)
  for (const sessionId of ['root-a', 'root-b']) {
    const view = projectLifeForModel(life.overview(day), sessionId, day)
    expect(view.schedule?.source).toBe('builtin-default')
    expect(view.today?.source).toBe('builtin-default')
    expect(view.tomorrow?.source).toBe('builtin-default')
    expect(view.truth).toBe('simulation_not_user_fact_or_real_experience')
  }
  await life.apply({ kind: 'schedule', wakeHour: 8, sleepHour: 1, note: '角色作息' }, { human: false, sessionId: 'root-a' }, signal())
  await life.apply({ kind: 'dayplan', date: day, title: '模拟读书日', mood: '', items: [{ start: '00:00', end: '24:00', activity: '读书', location: '虚拟小屋', detail: '', with: '' }] }, { human: false, sessionId: 'root-a' }, signal())
  const other = projectLifeForModel(life.overview(day), 'root-b', day)
  expect(other.schedule).toBeNull()
  expect(other.today).toBeNull()
  await expect(life.apply({ kind: 'schedule', wakeHour: 8, sleepHour: 1, note: '' }, { human: false, sessionId: 'root-b' }, signal())).rejects.toThrow('another source')
  const unknown = life.overview(day)
  delete unknown.schedule.source
  delete unknown.tomorrow!.source
  expect(projectLifeForModel(unknown, 'root-b', day).schedule).toBeNull()
  expect(projectLifeForModel(unknown, 'root-b', day).tomorrow).toBeNull()
})
