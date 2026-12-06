import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { HomeLifeStore } from '../src/life-store.ts'
import type { DayPlanItem, LifeCommand, LifeOverview } from '../src/life.ts'
import type { GenerationExpected } from '../src/generation.ts'

const roots: string[] = []
const owner = { human: true }
const alice = { human: false, sessionId: 'root-alice', turn: 4 }
const bob = { human: false, sessionId: 'root-bob', turn: 5 }
const item = (start: string, end: string): DayPlanItem => ({ start, end, activity: '看书', location: '家', detail: '', with: '' })
const signal = () => new AbortController().signal

afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-life-store-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  }
})
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-life-store-')); roots.push(root)
  const directory = join(root, 'companion')
  return { root, directory, store: await HomeLifeStore.open(directory) }
}
const jsonObject = z.record(z.string(), z.unknown())
async function readJSON(path: string): Promise<Record<string, unknown>> {
  return jsonObject.parse(JSON.parse(await readFile(path, 'utf8')))
}

it('rejects a stale owner plan snapshot and an unbased overwrite while allowing a new day', async () => {
  const { directory, store } = await fixture()
  const date = '2026-11-15'
  const plan = { kind: 'dayplan' as const, date, title: '原计划', mood: '平静', items: [item('00:00', '24:00')] }
  await store.apply(plan, owner, signal())
  const seen = store.overview(date).today!
  await store.apply({ ...plan, title: '另一个窗口的修改', expected: seen }, owner, signal())
  const before = await readFile(join(directory, 'dayplan', `${date}.json`), 'utf8')
  await expect(store.apply({ ...plan, title: '过期覆盖', expected: seen }, owner, signal())).rejects.toThrow(/changed/)
  await expect(store.apply({ ...plan, title: '没有基线' }, owner, signal())).rejects.toThrow(/changed/)
  expect(await readFile(join(directory, 'dayplan', `${date}.json`), 'utf8')).toBe(before)
  await store.apply({ ...plan, date: '2026-11-16', expected: null }, owner, signal())
  expect(store.overview('2026-11-16').today?.title).toBe('原计划')
})

it.each(['date', 'moodLabel', 'text'] as const)('rejects a diary edit when the original %s changes', async (field) => {
  const { directory, store } = await fixture()
  await store.apply({ kind: 'diary', date: '2026-11-13', text: '原正文', moodLabel: '平静' }, owner, signal())
  const original = store.overview('2026-11-13').diary[0]!
  const baseline = { expectedText: original.text, expectedDate: original.date, expectedMoodLabel: original.moodLabel }
  const edit = { kind: 'diary-edit' as const, id: original.id, ...baseline, date: original.date, text: original.text, moodLabel: original.moodLabel }
  const other = field === 'date' ? { date: '2026-11-14' } : field === 'moodLabel' ? { moodLabel: '开心' } : { text: '新正文' }
  await store.apply({ ...edit, ...other }, owner, signal())
  const before = await readFile(join(directory, 'diary.json'), 'utf8')
  await expect(store.apply({ ...edit, text: '过期正文' }, owner, signal())).rejects.toThrow(/changed/)
  expect(await readFile(join(directory, 'diary.json'), 'utf8')).toBe(before)
})

it('opens missing files read-only, returns independent defaults and makes no directory', async () => {
  const { root, directory, store } = await fixture()
  expect(await readdir(root)).toEqual([])
  const snapshot = store.overview('2026-12-31')
  expect(snapshot).toMatchObject({ diary: [], reviews: [], promises: [], today: null, tomorrow: null, history: [] })
  expect(snapshot.settings.diaryHour).toBe(23); expect(snapshot.schedule.wakeHour).toBe(8)
  snapshot.settings.diaryHour = 2; snapshot.schedule.blocks[0]!.text = 'changed'
  expect(store.overview('2026-12-31').settings.diaryHour).toBe(23)
  expect(store.overview('2026-12-31').schedule.blocks[0]!.text).not.toBe('changed')
  expect(await readdir(root)).toEqual([])
  expect(await HomeLifeStore.open(directory)).toBeInstanceOf(HomeLifeStore)
  expect(await readdir(root)).toEqual([])
})

it('removes only the owner-confirmed diary and review versions under the journal lock', async () => {
  const { directory, store } = await fixture()
  const day = '2026-11-13'
  await store.apply({ kind: 'diary', date: day, text: '仅测试日记' }, owner, signal())
  await store.apply({ kind: 'review', period: 'daily', date: day, text: '仅测试复盘' }, owner, signal())
  const snapshot = store.overview(day)
  const diary = snapshot.diary[0]!, review = snapshot.reviews[0]!
  await expect(store.removeHistory({ kind: 'diary', entry: { ...diary, text: '旧日记' } }, signal())).rejects.toThrow(/changed/u)
  await expect(store.removeHistory({ kind: 'review', entry: { ...review, text: '旧复盘' } }, signal())).rejects.toThrow(/changed/u)
  expect(store.overview(day).diary).toEqual([diary])
  expect(store.overview(day).reviews).toEqual([review])
  await store.removeHistory({ kind: 'diary', entry: diary }, signal())
  await store.removeHistory({ kind: 'review', entry: review }, signal())
  expect((await HomeLifeStore.open(directory)).overview(day)).toMatchObject({ diary: [], reviews: [] })
})

it('writes reference-shaped independent files and reads them after reopening', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-31T12:00:00Z'))
  const { directory, store } = await fixture()
  await store.apply({ kind: 'settings', settings: { diaryHour: 21, dayplanEnabled: false } }, owner, signal())
  await store.apply({ kind: 'diary', date: '2026-12-30', text: '记录选中的一天', moodLabel: '平静' }, alice, signal())
  await store.apply({ kind: 'diary', date: '2026-12-31', text: '手动编辑' }, owner, signal())
  await store.apply({ kind: 'review', period: 'weekly', date: '2027-01-01', text: '跨年复盘' }, alice, signal())
  await store.apply({ kind: 'promise', text: '告诉你结果', dueAt: 1893456000000 }, alice, signal())
  await store.apply({ kind: 'schedule', wakeHour: 8, sleepHour: 23, note: '今天早起' }, owner, signal())
  await store.apply({ kind: 'dayplan', date: '2026-12-31', title: '阅读', mood: '平静', items: [item('09:00', '12:00')] }, owner, signal())
  await store.apply({ kind: 'dayplan', date: '2027-01-01', title: '明天', mood: '', items: [item('09:00', '12:00')] }, owner, signal())
  const diary = await readJSON(join(directory, 'diary.json'))
  expect(diary).toMatchObject({ version: 1, entries: [
    { date: '2026-12-30', text: '记录选中的一天', moodLabel: '平静', source: 'root-alice' },
    { date: '2026-12-31', text: '手动编辑', source: 'owner-ui' },
  ], reviews: { 'weekly:2026-W53': { kind: 'weekly', key: '2026-W53', text: '跨年复盘', meta: { source: 'root-alice', turn: 4 } } } })
  expect(await readJSON(join(directory, 'promises.json'))).toMatchObject({ version: 1, items: [{ text: '告诉你结果', status: 'pending', source: 'root-alice', conversation: 'root-alice', dueAt: 1893456000000 }] })
  expect(await readJSON(join(directory, 'schedule.json'))).toMatchObject({ wakeHour: 8, sleepHour: 23, note: '今天早起' })
  expect(await readJSON(join(directory, 'life-settings.json'))).toMatchObject({ diaryHour: 21, dayplanEnabled: false })
  expect(await readJSON(join(directory, 'dayplan', '2026-12-31.json'))).toMatchObject({ date: '2026-12-31', title: '阅读' })
  expect((await readdir(directory)).sort()).toEqual(['dayplan', 'diary.json', 'life-settings.json', 'promises.json', 'schedule.json'].sort())
  const reopened = await HomeLifeStore.open(directory), overview = reopened.overview('2026-12-31')
  expect(overview.today?.title).toBe('阅读'); expect(overview.tomorrow?.title).toBe('明天')
  expect(overview.diary[0]?.date).toBe('2026-12-30'); expect(overview.reviews[0]?.key).toBe('2026-W53')
  expect(overview.settings.diaryHour).toBe(21); expect(overview.promises[0]?.conversation).toBe('root-alice')
})

it('keeps reference extension fields when mutating a pre-existing document', async () => {
  const { directory } = await fixture(); await mkdir(join(directory, 'dayplan'), { recursive: true })
  await writeFile(join(directory, 'diary.json'), JSON.stringify({ version: 1, custom: 'keep', entries: [{ id: 'old', date: '2026-01-01', text: 'old', moodLabel: '', source: 'manual', createdAt: 1, annotation: 'keep' }], reviews: {} }))
  await writeFile(join(directory, 'promises.json'), JSON.stringify({ version: 1, items: [{ id: 'p-old', text: 'old', dueAt: 0, status: 'pending', source: 'chat', conversation: 'root-alice', createdAt: 1, doneAt: 0, remindedAt: 0, extra: 'keep' }] }))
  await writeFile(join(directory, 'dayplan', '2026-01-01.json'), JSON.stringify({ date: '2026-01-01', dayType: '宅家日', hint: '原提示', generatedAt: '2026-01-01T00:00:00.000Z', changes: [{ at: 'then', note: 'old' }], title: 'old', mood: '', items: [item('00:00', '24:00')], source: 'llm' }))
  const store = await HomeLifeStore.open(directory)
  await store.apply({ kind: 'diary', date: '2026-01-02', text: 'new' }, owner, signal())
  await store.apply({ kind: 'promise-status', id: 'p-old', status: 'done' }, alice, signal())
  await store.apply({ kind: 'dayplan', date: '2026-01-01', title: 'new', expected: await store.readDayPlan('2026-01-01', signal()), mood: '', items: [item('00:00', '24:00')] }, owner, signal())
  const diary = await readJSON(join(directory, 'diary.json'))
  expect(diary.custom).toBe('keep')
  expect(diary).toHaveProperty('entries.0.annotation', 'keep')
  expect(await readJSON(join(directory, 'promises.json'))).toHaveProperty('items.0', expect.objectContaining({ extra: 'keep', status: 'done' }))
  expect(await readJSON(join(directory, 'dayplan', '2026-01-01.json'))).toMatchObject({ dayType: '宅家日', hint: '原提示', changes: [{ at: 'then', note: 'old' }], source: 'owner-ui', title: 'new' })
})

it('records source and blocks cross-session replacement of schedule and dayplans unless the owner or Host authorizes it', async () => {
  const { directory, store } = await fixture()
  const schedule: LifeCommand = { kind: 'schedule', wakeHour: 8, sleepHour: 23, note: 'a' }
  const plan: LifeCommand = { kind: 'dayplan', date: '2026-11-13', title: 'a', mood: '', items: [item('00:00', '24:00')] }
  await store.apply({ ...schedule, blocks: [{ start: 9, end: 10, text: 'alice-private-block' }] }, alice, signal())
  await store.apply(plan, alice, signal())
  const schedulePath = join(directory, 'schedule.json'), planPath = join(directory, 'dayplan', '2026-11-13.json')
  const previousPlan = await readJSON(planPath)
  previousPlan.dayType = 'alice-private-type'; previousPlan.hint = 'alice-private-hint'; previousPlan.changes = [{ at: 'then', note: 'alice-private-change' }]; previousPlan.extra = 'alice-private-extra'
  await writeFile(planPath, JSON.stringify(previousPlan))
  const beforeSchedule = await readFile(schedulePath, 'utf8'), beforePlan = await readFile(planPath, 'utf8')
  expect(JSON.parse(beforeSchedule)).toHaveProperty('source', 'root-alice')
  expect(JSON.parse(beforePlan)).toHaveProperty('source', 'root-alice')
  await expect(store.apply({ ...schedule, note: 'b' }, bob, signal())).rejects.toThrow()
  await expect(store.apply({ ...plan, title: 'b' }, bob, signal())).rejects.toThrow()
  expect(await readFile(schedulePath, 'utf8')).toBe(beforeSchedule); expect(await readFile(planPath, 'utf8')).toBe(beforePlan)
  const approvedView = (await HomeLifeStore.open(directory)).overview('2026-11-13')
  await store.apply({ ...schedule, note: 'approved' }, { ...bob, approvedOverwrite: true, expected: { kind: 'schedule', value: approvedView.schedule } }, signal())
  await store.apply({ ...plan, title: 'approved' }, { ...bob, approvedOverwrite: true, expected: { kind: 'dayplan', date: '2026-11-13', value: approvedView.today } }, signal())
  const approvedSchedule = await readJSON(schedulePath), approvedPlan = await readJSON(planPath)
  expect(approvedSchedule.source).toBe('root-bob'); expect(approvedSchedule.blocks).toEqual([])
  expect(JSON.stringify(approvedSchedule)).not.toContain('alice-private')
  expect(approvedPlan).toMatchObject({ source: 'root-bob', dayType: '', hint: '', changes: [] })
  expect(JSON.stringify(approvedPlan)).not.toContain('alice-private')
  await store.apply({ ...schedule, note: 'owner' }, owner, signal())
  await store.apply({ ...plan, title: 'owner', expected: await store.readDayPlan(plan.date, signal()) }, owner, signal())
  await expect(store.apply(schedule, bob, signal())).rejects.toThrow()
  await expect(store.apply(plan, bob, signal())).rejects.toThrow()
  const reopened = await HomeLifeStore.open(directory)
  expect(reopened.overview('2026-11-13').schedule.source).toBe('owner-ui')
  expect(reopened.overview('2026-11-13').today?.source).toBe('owner-ui')
})

it('limits review counts to the Session and does not transfer prior metadata on approved cross-source replacement', async () => {
  const { directory, store } = await fixture()
  await store.apply({ kind: 'diary', date: '2026-11-13', text: 'alice-day' }, alice, signal())
  await store.apply({ kind: 'diary', date: '2026-11-13', text: 'bob-day' }, bob, signal())
  const review: LifeCommand = { kind: 'review', period: 'daily', date: '2026-11-13', text: 'alice-review' }
  await store.apply(review, alice, signal())
  const path = join(directory, 'diary.json'), data = await readJSON(path)
  const key = 'daily:2026-11-13'
  const reviews = jsonObject.parse(data.reviews)
  const previous = jsonObject.parse(reviews[key])
  const meta = jsonObject.parse(previous.meta)
  expect(meta.count).toBe(1)
  await writeFile(path, JSON.stringify({ ...data, reviews: { ...reviews, [key]: {
    ...previous, meta: { ...meta, private: 'alice-private-meta' }, extra: 'alice-private-extra',
  } } }))
  await expect(store.apply({ ...review, text: 'bob-review' }, bob, signal())).rejects.toThrow()
  const approvedReview = (await HomeLifeStore.open(directory)).overview('2026-11-13').reviews[0] ?? null
  await store.apply({ ...review, text: 'bob-review' }, { ...bob, approvedOverwrite: true, expected: { kind: 'review', period: 'daily', key: '2026-11-13', value: approvedReview } }, signal())
  const result = jsonObject.parse((await readJSON(path)).reviews)[key]
  expect(result).toMatchObject({ text: 'bob-review', meta: { count: 1, source: 'root-bob' } })
  expect(JSON.stringify(result)).not.toContain('alice-private')
})

it('edits the existing diary entry with source ownership and an exact original-text CAS', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
  const { directory, store } = await fixture()
  await store.apply({ kind: 'diary', date: '2026-11-12', text: '初稿', moodLabel: '平静' }, alice, signal())
  const initial = store.overview('2026-11-12').diary[0]!
  const edit: LifeCommand = { kind: 'diary-edit', id: initial.id, expectedText: '初稿', expectedDate: initial.date, expectedMoodLabel: initial.moodLabel, date: '2026-11-13', text: '修订稿', moodLabel: '开心' }
  await expect(store.apply(edit, bob, signal())).rejects.toThrow()
  clock.mockReturnValue(1_700_000_001_000)
  await store.apply(edit, owner, signal())
  const diary = (await HomeLifeStore.open(directory)).overview('2026-11-13').diary
  expect(diary).toHaveLength(1)
  expect(diary[0]).toMatchObject({ id: initial.id, createdAt: initial.createdAt, source: 'root-alice', date: '2026-11-13', text: '修订稿', moodLabel: '开心' })
  const path = join(directory, 'diary.json'), saved = await readFile(path, 'utf8')
  await expect(store.apply({ ...edit, text: '过期覆盖' }, alice, signal())).rejects.toThrow()
  await expect(store.apply({ ...edit, id: 'missing', expectedText: '修订稿' }, owner, signal())).rejects.toThrow()
  const missingExpectation = { kind: 'diary-edit', id: initial.id, date: '2026-11-13', text: '绕过CAS' }
  await expect(Reflect.apply(store.apply.bind(store), undefined, [missingExpectation, owner, signal()])).rejects.toThrow()
  expect(await readFile(path, 'utf8')).toBe(saved)
  await store.apply({ kind: 'diary-edit', id: initial.id, expectedText: '修订稿', date: '2026-11-13', text: '再次修订' }, alice, signal())
  expect(store.overview('2026-11-13').diary[0]).toMatchObject({ id: initial.id, createdAt: initial.createdAt, text: '再次修订', moodLabel: '开心' })
})

it('retains explicit day type and hint while rejecting invalid fields and isolating approved replacements', async () => {
  const { directory, store } = await fixture()
  const plan: LifeCommand = { kind: 'dayplan', date: '2026-11-13', title: '原日程', mood: '', items: [item('00:00', '24:00')], dayType: '宅家日', hint: ' 安静的一天 ' }
  await store.apply(plan, alice, signal())
  const path = join(directory, 'dayplan', '2026-11-13.json')
  expect(await readJSON(path)).toMatchObject({ dayType: '宅家日', hint: ' 安静的一天 ' })
  await store.apply({ kind: 'dayplan', date: '2026-11-13', title: '同源编辑', mood: '', items: [item('00:00', '24:00')] }, alice, signal())
  expect(await readJSON(path)).toMatchObject({ dayType: '宅家日', hint: ' 安静的一天 ' })
  const saved = await readFile(path, 'utf8')
  await expect(Reflect.apply(store.apply.bind(store), undefined, [{ ...plan, hint: 1 }, alice, signal()])).rejects.toThrow()
  await expect(store.apply({ ...plan, dayType: 'x'.repeat(81) }, alice, signal())).rejects.toThrow()
  expect(await readFile(path, 'utf8')).toBe(saved)
  await store.apply({ ...plan, title: '另一会话', dayType: '散步日', hint: '新提示' }, { ...bob, approvedOverwrite: true, expected: { kind: 'dayplan', date: '2026-11-13', value: store.overview('2026-11-13').today } }, signal())
  expect(await readJSON(path)).toMatchObject({ source: 'root-bob', dayType: '散步日', hint: '新提示' })
})

it('advances evolvedAt on model schedule changes and only updatedAt on human saves', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
  const { directory, store } = await fixture()
  const schedule: LifeCommand = { kind: 'schedule', wakeHour: 9, sleepHour: 1, note: '模型演化' }
  await store.apply(schedule, alice, signal())
  expect(await readJSON(join(directory, 'schedule.json'))).toMatchObject({ evolvedAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000 })
  clock.mockReturnValue(1_700_000_001_000)
  await store.apply({ ...schedule, note: '主人修改' }, owner, signal())
  expect(await readJSON(join(directory, 'schedule.json'))).toMatchObject({ source: 'owner-ui', evolvedAt: 1_700_000_000_000, updatedAt: 1_700_000_001_000 })
  clock.mockReturnValue(1_700_000_002_000)
  await store.apply({ ...schedule, note: '批准后重新演化' }, { ...bob, approvedOverwrite: true, expected: { kind: 'schedule', value: store.overview('2026-11-13').schedule } }, signal())
  expect(await readJSON(join(directory, 'schedule.json'))).toMatchObject({ source: 'root-bob', evolvedAt: 1_700_000_002_000, updatedAt: 1_700_000_002_000 })
})

it('does not let a model silently overwrite legacy plans with unknown provenance', async () => {
  const { directory } = await fixture(); await mkdir(join(directory, 'dayplan'), { recursive: true })
  const planPath = join(directory, 'dayplan', '2026-11-13.json')
  await writeFile(planPath, JSON.stringify({ date: '2026-11-13', dayType: '', hint: '', generatedAt: '', changes: [], title: 'legacy', mood: '', items: [item('00:00', '24:00')] }))
  const store = await HomeLifeStore.open(directory)
  await expect(store.apply({ kind: 'dayplan', date: '2026-11-13', title: 'new', mood: '', items: [item('00:00', '24:00')] }, alice, signal())).rejects.toThrow()
  expect((await readJSON(planPath)).title).toBe('legacy')
})

it('settles and removes promises durably with session-local deduplication and authorization', async () => {
  const { directory, store } = await fixture()
  await store.apply({ kind: 'promise', text: '同一件事' }, alice, signal())
  await store.apply({ kind: 'promise', text: '同一件事' }, alice, signal())
  await store.apply({ kind: 'promise', text: '同一件事' }, bob, signal())
  const [first, second] = store.overview('2026-01-01').promises
  expect(first).toBeDefined(); expect(second).toBeDefined(); expect(store.overview('2026-01-01').promises).toHaveLength(2)
  await expect(store.apply({ kind: 'promise-status', id: second!.id, status: 'done' }, alice, signal())).rejects.toThrow()
  await store.apply({ kind: 'promise-status', id: first!.id, status: 'done' }, alice, signal())
  let reopened = await HomeLifeStore.open(directory)
  const settled = reopened.overview('2026-01-01').promises[0]
  expect(settled?.status).toBe('done')
  expect(typeof settled?.doneAt).toBe('number')
  expect(settled?.doneAt).toBeGreaterThan(0)
  await store.apply({ kind: 'promise-remove', id: second!.id }, owner, signal())
  reopened = await HomeLifeStore.open(directory)
  expect(reopened.overview('2026-01-01').promises.map(value => value.id)).toEqual([first!.id])
})

it('rejects overlong and invalid commands before touching existing data', async () => {
  const { root, directory, store } = await fixture()
  const bad: LifeCommand[] = [
    { kind: 'diary', date: '2026-11-13', text: '字'.repeat(2001) },
    { kind: 'review', period: 'monthly', date: '2026-11-13', text: '字'.repeat(4001) },
    { kind: 'promise', text: '字'.repeat(301) }, { kind: 'promise', text: 'x', dueAt: Number.NaN },
    { kind: 'diary', date: '../../outside', text: 'x' }, { kind: 'dayplan', date: '2026-02-29', title: '', mood: '', items: [item('00:00', '24:00')] },
    { kind: 'settings', settings: { diaryHour: 24 } }, { kind: 'schedule', wakeHour: -1, sleepHour: 1, note: '' },
    { kind: 'dayplan', date: '2026-11-13', title: '', mood: '', items: [item('23:60', '24:00')] },
  ]
  for (const command of bad) await expect(store.apply(command, owner, signal())).rejects.toThrow()
  await expect(store.apply({ kind: 'promise', text: 'x' }, { human: false }, signal())).rejects.toThrow()
  expect(await readdir(root)).toEqual([])
  await store.apply({ kind: 'diary', date: '2026-11-13', text: '😀'.repeat(2000) }, owner, signal())
  expect(await readJSON(join(directory, 'diary.json'))).toHaveProperty('entries.0.text', '😀'.repeat(2000))
})

it('fails closed on corrupt data at open and before mutation without overwriting it', async () => {
  const { directory, store } = await fixture(); await mkdir(directory, { recursive: true })
  const path = join(directory, 'diary.json')
  for (const damaged of ['{broken', JSON.stringify({ version: 2, entries: [], reviews: {} }), JSON.stringify({ version: 1, entries: 'wrong', reviews: {} })]) {
    await writeFile(path, damaged)
    await expect(HomeLifeStore.open(directory)).rejects.toThrow()
    await expect(store.apply({ kind: 'diary', date: '2026-11-13', text: 'new' }, owner, signal())).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe(damaged)
    expect(store.overview('2026-11-13').diary).toEqual([])
  }
})

it('accepts reference review scalar metadata but rejects nested metadata at the persistence boundary', async () => {
  const { directory } = await fixture(); await mkdir(directory, { recursive: true })
  const path = join(directory, 'diary.json')
  const data = { version: 1, entries: [], reviews: { 'daily:2026-11-13': { kind: 'daily', key: '2026-11-13', text: 'review', createdAt: 1, meta: { source: 'root-alice', count: 0, checked: true, legacy: null } } } }
  await writeFile(path, JSON.stringify(data))
  const store = await HomeLifeStore.open(directory)
  expect(store.overview('2026-11-13').reviews[0]?.meta).toEqual({ source: 'root-alice', count: 0, checked: true, legacy: null })
  await store.apply({ kind: 'review', period: 'daily', date: '2026-11-13', text: 'updated' }, alice, signal())
  expect(await readJSON(path)).toHaveProperty(['reviews', 'daily:2026-11-13', 'meta'], expect.objectContaining({ checked: true, legacy: null }))
  const damaged = JSON.stringify({ ...data, reviews: { 'daily:2026-11-13': { ...data.reviews['daily:2026-11-13'], meta: { nested: { x: 1 } } } } })
  await writeFile(path, damaged)
  await expect(HomeLifeStore.open(directory)).rejects.toThrow()
  await expect(store.apply({ kind: 'review', period: 'daily', date: '2026-11-13', text: 'must not save' }, alice, signal())).rejects.toThrow()
  expect(await readFile(path, 'utf8')).toBe(damaged)
})

it('serializes same-instance writes, re-reads under cross-instance file locks and waits for idle', async () => {
  const { directory, store } = await fixture(), other = await HomeLifeStore.open(directory)
  await Promise.all([
    store.apply({ kind: 'diary', date: '2026-11-13', text: 'a' }, alice, signal()),
    store.apply({ kind: 'diary', date: '2026-11-13', text: 'b' }, alice, signal()),
    other.apply({ kind: 'diary', date: '2026-11-13', text: 'c' }, bob, signal()),
  ])
  await store.idle(); await other.idle()
  const reopened = await HomeLifeStore.open(directory)
  expect(reopened.overview('2026-11-13').diary.map(value => value.text).sort()).toEqual(['a', 'b', 'c'])
})

it('captures the command and authenticated source at enqueue time', async () => {
  const { store } = await fixture()
  const command: LifeCommand = { kind: 'diary', date: '2026-11-13', text: 'original' }
  const source = { human: false, sessionId: 'root-alice', turn: 4 }
  const pending = store.apply(command, source, signal())
  command.text = 'changed while queued'; source.sessionId = 'root-bob'; source.turn = 99
  await pending
  expect(store.overview('2026-11-13').diary[0]).toMatchObject({ text: 'original', source: 'root-alice' })
})

it('cancels a queued lock waiter without writing or publishing a new snapshot', async () => {
  const { directory, store } = await fixture()
  await store.apply({ kind: 'diary', date: '2026-11-13', text: 'original' }, owner, signal())
  const path = join(directory, 'diary.json'), before = await readFile(path, 'utf8')
  let enter!: () => void, release!: () => void
  const entered = new Promise<void>((resolve) => { enter = resolve })
  const wait = new Promise<void>((resolve) => { release = resolve })
  const holder = withFileLock(path, async () => { enter(); await wait })
  await entered
  const controller = new AbortController()
  const pending = store.apply({ kind: 'diary', date: '2026-11-13', text: 'cancelled' }, owner, controller.signal)
  const rejected = expect(pending).rejects.toBeDefined()
  controller.abort(); await rejected; release(); await holder; await store.idle()
  expect(await readFile(path, 'utf8')).toBe(before)
  expect(store.overview('2026-11-13').diary.map(value => value.text)).toEqual(['original'])
})

type GenerationCase = {
  seed: LifeCommand
  edit: LifeCommand
  generated: LifeCommand
  path: string
  expected: (overview: LifeOverview) => GenerationExpected
}

const generationCases: GenerationCase[] = [
  {
    seed: { kind: 'diary', date: '2026-11-13', text: '最初的日记' },
    edit: { kind: 'diary', date: '2026-11-13', text: '主人追加的日记' },
    generated: { kind: 'diary', date: '2026-11-13', text: '模型生成的日记' },
    path: 'diary.json', expected: view => ({ kind: 'diary', date: '2026-11-13', entries: view.diary }),
  },
  {
    seed: { kind: 'review', period: 'weekly', date: '2026-11-13', text: '最初的周复盘' },
    edit: { kind: 'review', period: 'weekly', date: '2026-11-14', text: '主人修改的同一周' },
    generated: { kind: 'review', period: 'weekly', date: '2026-11-13', text: '模型生成的周复盘' },
    path: 'diary.json', expected: view => ({ kind: 'review', period: 'weekly', key: '2026-W46', value: view.reviews[0] ?? null }),
  },
  {
    seed: { kind: 'dayplan', date: '2026-11-13', title: '最初的日程', mood: '', items: [item('00:00', '24:00')] },
    edit: { kind: 'dayplan', date: '2026-11-13', title: '主人修改的日程', mood: '', items: [item('00:00', '24:00')] },
    generated: { kind: 'dayplan', date: '2026-11-13', title: '模型生成的日程', mood: '', items: [item('00:00', '24:00')] },
    path: 'dayplan/2026-11-13.json', expected: view => ({ kind: 'dayplan', date: '2026-11-13', value: view.today }),
  },
  {
    seed: { kind: 'schedule', wakeHour: 9, sleepHour: 1, note: '最初的作息' },
    edit: { kind: 'schedule', wakeHour: 8, sleepHour: 23, note: '主人修改的作息' },
    generated: { kind: 'schedule', wakeHour: 7, sleepHour: 23, note: '模型生成的作息' },
    path: 'schedule.json', expected: view => ({ kind: 'schedule', value: view.schedule }),
  },
]

it.each(generationCases)('compares the $path generation snapshot with the file under its lock', async (test) => {
  const { directory, store } = await fixture()
  await store.apply(test.seed, owner, signal())
  const expected = test.expected(store.overview('2026-11-13'))
  const other = await HomeLifeStore.open(directory)
  await other.apply(test.edit.kind === 'dayplan' ? { ...test.edit, expected: await other.readDayPlan(test.edit.date, signal()) } : test.edit, owner, signal())
  const path = join(directory, test.path), before = await readFile(path, 'utf8')
  await expect(store.apply(test.generated, { ...bob, approvedOverwrite: true, expected }, signal())).rejects.toThrow(/changed/i)
  expect(await readFile(path, 'utf8')).toBe(before)
})

it.each(generationCases)('accepts the unchanged $path snapshot, preserving real Session source', async (test) => {
  const { directory, store } = await fixture()
  await store.apply(test.seed, owner, signal())
  const expected = test.expected(store.overview('2026-11-13'))
  await store.apply(test.generated, { ...bob, approvedOverwrite: true, expected }, signal())
  const reopened = await HomeLifeStore.open(directory), view = reopened.overview('2026-11-13')
  if (test.generated.kind === 'diary') expect(view.diary.at(-1)).toMatchObject({ text: test.generated.text, source: 'root-bob' })
  else if (test.generated.kind === 'review') expect(view.reviews[0]).toMatchObject({ text: test.generated.text, meta: { source: 'root-bob' } })
  else if (test.generated.kind === 'dayplan') expect(view.today).toMatchObject({ title: test.generated.title, source: 'root-bob' })
  else if (test.generated.kind === 'schedule') expect(view.schedule).toMatchObject({ note: test.generated.note, source: 'root-bob' })
  else throw new Error('unexpected test command')
})

it('accepts missing schedule and diary targets against the exact default and empty snapshots', async () => {
  const { store } = await fixture()
  const expectedSchedule: GenerationExpected = { kind: 'schedule', value: store.overview('2026-11-13').schedule }
  const expectedDiary: GenerationExpected = { kind: 'diary', date: '2026-11-13', entries: [] }
  await store.apply({ kind: 'schedule', wakeHour: 8, sleepHour: 23, note: '新作息' }, { ...bob, approvedOverwrite: true, expected: expectedSchedule }, signal())
  await store.apply({ kind: 'diary', date: '2026-11-13', text: '新日记' }, { ...bob, approvedOverwrite: true, expected: expectedDiary }, signal())
  expect(store.overview('2026-11-13').schedule.source).toBe('root-bob')
  expect(store.overview('2026-11-13').diary[0]).toMatchObject({ text: '新日记', source: 'root-bob' })
})

it('re-reads the changed file after waiting behind its file lock', async () => {
  const { directory, store } = await fixture()
  await store.apply({ kind: 'schedule', wakeHour: 9, sleepHour: 1, note: '点击前' }, owner, signal())
  const expected: GenerationExpected = { kind: 'schedule', value: store.overview('2026-11-13').schedule }
  const path = join(directory, 'schedule.json')
  let entered = () => {}, release = () => {}
  const locked = new Promise<void>((resolve) => { entered = resolve })
  const proceed = new Promise<void>((resolve) => { release = resolve })
  const holder = withFileLock(path, async () => {
    entered()
    await proceed
    const current = await readJSON(path)
    await writeFile(path, JSON.stringify({ ...current, note: '锁等待期间主人修改', source: 'owner-ui' }))
  })
  await locked
  const pending = store.apply({ kind: 'schedule', wakeHour: 7, sleepHour: 23, note: '不能覆盖' }, { ...bob, approvedOverwrite: true, expected }, signal())
  const rejected = expect(pending).rejects.toThrow(/changed/i)
  release(); await holder; await rejected
  expect((await readJSON(path)).note).toBe('锁等待期间主人修改')
})

it('rejects incomplete or mismatched generation approvals and never authorizes diary-edit', async () => {
  const { store } = await fixture()
  await store.apply({ kind: 'diary', date: '2026-11-13', text: '原文' }, bob, signal())
  const entry = store.overview('2026-11-13').diary[0]!
  const expected: GenerationExpected = { kind: 'diary', date: '2026-11-13', entries: [entry] }
  await expect(store.apply({ kind: 'schedule', wakeHour: 8, sleepHour: 23, note: '' }, { ...bob, approvedOverwrite: true }, signal())).rejects.toThrow()
  await expect(store.apply({ kind: 'diary', date: '2026-11-14', text: '不同日期' }, { ...bob, approvedOverwrite: true, expected }, signal())).rejects.toThrow()
  await expect(store.apply({ kind: 'diary-edit', id: entry.id, date: entry.date, text: '越权覆盖', expectedText: entry.text }, { ...bob, approvedOverwrite: true, expected }, signal())).rejects.toThrow()
  expect(store.overview('2026-11-13').diary).toEqual([entry])
  await store.apply({ kind: 'diary-edit', id: entry.id, date: entry.date, text: '普通同来源编辑', expectedText: entry.text }, bob, signal())
  expect(store.overview('2026-11-13').diary[0]?.text).toBe('普通同来源编辑')
})

it('reads complete future and terminal-date plans from the owner file without creating missing plans', async () => {
  const { directory, store } = await fixture()
  expect(await store.readDayPlan('9999-12-31', signal())).toBeNull()
  await expect(readdir(directory)).rejects.toMatchObject({ code: 'ENOENT' })
  const other = await HomeLifeStore.open(directory)
  await other.apply({ kind: 'dayplan', date: '9999-12-31', title: '历法末日', mood: '', hint: '完整提示', items: [item('00:00', '24:00')] }, owner, signal())
  const seen = await store.readDayPlan('9999-12-31', signal())
  expect(seen).toMatchObject({ date: '9999-12-31', title: '历法末日', hint: '完整提示', source: 'owner-ui' })
  expect(other.overview('9999-12-31').tomorrow).toBeNull()
  await store.apply({ kind: 'dayplan', date: '9999-12-31', title: '用户更正', mood: '', items: [item('00:00', '24:00')], expected: seen }, owner, signal())
  expect((await store.readDayPlan('9999-12-31', signal()))?.title).toBe('用户更正')
  expect(seen?.title).toBe('历法末日')
  await expect(store.readDayPlan('../outside', signal())).rejects.toThrow()
})
