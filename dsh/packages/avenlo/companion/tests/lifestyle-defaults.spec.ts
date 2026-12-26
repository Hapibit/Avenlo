import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { closeAllCompanionCoreDbs, openCompanionCoreDb } from '../src/core-db-client.ts'
import { HomeLifeStore } from '../src/life-store.ts'
import { HomeBodyStore } from '../src/body-store.ts'
import { cycleDay } from '../src/body.ts'
import { projectLifeForModel } from '../src/context.ts'
import { defaultLifeSettings } from '../src/life.ts'
import { readKvSnapshot, writeRawKv } from './fixtures/sqlite-test-helpers.ts'

const roots: string[] = []
const now = new Date(2026, 0, 5, 12).getTime(), day = '2026-01-05'
const signal = () => new AbortController().signal
const canonical = { hunger: 0.3, thirst: 0.2, sleepiness: 0.2 }
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-lifestyle-defaults-'))
  roots.push(root)
  return { root, dbPath: join(root, 'avenlo-core.sqlite') }
}
afterEach(async () => {
  closeAllCompanionCoreDbs()
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-lifestyle-defaults-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  }
})

function readDayplanPayloads(dbPath: string, dates: readonly string[]): (string | undefined)[] {
  const db = openCompanionCoreDb(dbPath)
  try {
    return db.withRead((_db, prepare) => dates.map((date) => {
      const row = prepare('SELECT payload_json FROM companion_dayplans WHERE date = ?').get(date) as { payload_json?: string } | undefined
      return row?.payload_json
    }), [])
  } finally {
    db.close()
  }
}

it('keeps direct opens read-only unless initialization is requested', async () => {
  const { root, dbPath } = await fixture()
  await HomeLifeStore.open(dbPath)
  await HomeBodyStore.open(dbPath)
  expect(readKvSnapshot(dbPath, ['life_settings', 'schedule', 'body', 'physiology'])).toEqual([undefined, undefined, undefined, undefined])
  expect((await readdir(root)).filter(name => name.endsWith('.json'))).toEqual([])
})

it('persists complete simulated defaults once and never rolls the initial plans forward', async () => {
  const { dbPath } = await fixture(), life = await HomeLifeStore.open(dbPath, now)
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
  const beforeKv = readKvSnapshot(dbPath, ['life_settings', 'schedule'])
  const beforePlans = readDayplanPayloads(dbPath, ['2026-01-05', '2026-01-06'])
  await HomeLifeStore.open(dbPath, new Date(2026, 0, 8, 12).getTime())
  expect(readKvSnapshot(dbPath, ['life_settings', 'schedule'])).toEqual(beforeKv)
  expect(readDayplanPayloads(dbPath, ['2026-01-05', '2026-01-06'])).toEqual(beforePlans)
  expect((await HomeLifeStore.open(dbPath)).overview('2026-01-08').today).toBeNull()
})

it.each([[2026, 0, 5], [2024, 2, 5]] as const)(
  'initializes generic body defaults without fabricating a menstrual cycle (%i/%i/%i)', async (year, month, date) => {
    const { root, dbPath } = await fixture(), at = new Date(year, month, date, 12).getTime()
    const body = await HomeBodyStore.open(dbPath, at)
    const dateKey = `${year}-${String(month + 1).padStart(2, '0')}-${String(date).padStart(2, '0')}`
    const overview = body.overview(dateKey.slice(0, 7), dateKey, canonical)
    const config = overview.config
    expect(config).toMatchObject({ cycleStart: '', cycleDays: 28, periodDays: 5, jitter: 0, extraPrompt: '' })
    expect(cycleDay(config, dateKey)).toBe(0)
    expect(overview.phase).toBeNull()
    expect(overview.forecast).toBeNull()
    expect(overview.hormones).toBeNull()
    expect(config.note).not.toBe('')
    expect(config.alwaysPrompt).not.toBe('')
    const before = readKvSnapshot(dbPath, ['body'])[0]
    await HomeBodyStore.open(dbPath, at + 10 * 86_400_000)
    expect(readKvSnapshot(dbPath, ['body'])[0]).toBe(before)
    expect(readKvSnapshot(dbPath, ['physiology'])[0]).toBeUndefined()
    expect((await readdir(root)).filter(name => name.endsWith('.json'))).toEqual([])
  })

it('preserves existing values and explicit clearing rather than reseeding them', async () => {
  const { dbPath } = await fixture()
  writeRawKv(dbPath, 'body', JSON.stringify({ cycleStart: '', note: '', alwaysPrompt: '', extraPrompt: '', enabled: false, intimacy: 17 }))
  const bodyBefore = readKvSnapshot(dbPath, ['body'])[0]
  const body = await HomeBodyStore.open(dbPath, now)
  expect(body.overview('2026-01', day, canonical).config).toMatchObject({ cycleStart: '', note: '', alwaysPrompt: '', enabled: false, intimacy: 17 })
  expect(readKvSnapshot(dbPath, ['body'])[0]).toBe(bodyBefore)
  writeRawKv(dbPath, 'life_settings', JSON.stringify({ ...defaultLifeSettings(), dayplanEnabled: false }))
  const life = await HomeLifeStore.open(dbPath, now)
  expect(life.overview(day).settings.dayplanEnabled).toBe(false)
  expect(life.overview(day).today).toBeNull()
  expect(readKvSnapshot(dbPath, ['schedule'])[0]).toBeUndefined()
})

it('recovers partial initialization and serializes competing opens without replacing owner rows', async () => {
  const { dbPath } = await fixture(), original = await HomeLifeStore.open(dbPath)
  await original.apply({ kind: 'schedule', wakeHour: 7, sleepHour: 23, note: '', blocks: [] }, { human: true }, signal())
  const before = readKvSnapshot(dbPath, ['schedule'])[0]
  await original.apply({ kind: 'dayplan', date: day, title: '保留', mood: '', items: [{ start: '00:00', end: '24:00', activity: '休息', location: '', detail: '', with: '' }] }, { human: true }, signal())
  const planBefore = readDayplanPayloads(dbPath, [day])[0]
  await Promise.all(Array.from({ length: 4 }, () => HomeLifeStore.open(dbPath, now)))
  await Promise.all(Array.from({ length: 4 }, () => HomeBodyStore.open(dbPath, now)))
  expect(readKvSnapshot(dbPath, ['schedule'])[0]).toBe(before)
  expect(readDayplanPayloads(dbPath, [day])[0]).toBe(planBefore)
  const life = await HomeLifeStore.open(dbPath)
  expect(life.overview(day).tomorrow).toMatchObject({ date: '2026-01-06', source: 'builtin-default' })
  expect(JSON.parse(readKvSnapshot(dbPath, ['life_settings'])[0]!)).toEqual(defaultLifeSettings())
})

it('exposes builtins to roots and permits replacing only builtin defaults without owner approval', async () => {
  const { dbPath } = await fixture(), life = await HomeLifeStore.open(dbPath, now)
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
