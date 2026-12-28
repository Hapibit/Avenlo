import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { closeAllCompanionCoreDbs, openCompanionCoreDb } from '../src/core-db-client.ts'
import { HomeLifeStore } from '../src/life-store.ts'
import type { DayPlanItem, LifeCommand, LifeOverview } from '../src/life.ts'
import type { GenerationExpected } from '../src/generation.ts'
import { readKvSnapshot, writeRawKv } from './fixtures/sqlite-test-helpers.ts'

const roots: string[] = []
const owner = { human: true }
const alice = { human: false, sessionId: 'root-alice', turn: 4 }
const bob = { human: false, sessionId: 'root-bob', turn: 5 }
const item = (start: string, end: string): DayPlanItem => ({ start, end, activity: '看书', location: '家', detail: '', with: '' })
const signal = () => new AbortController().signal

afterEach(async () => {
  vi.restoreAllMocks()
  closeAllCompanionCoreDbs()
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-life-store-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  }
})
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-life-store-')); roots.push(root)
  const dbPath = join(root, 'avenlo-core.sqlite')
  return { root, dbPath, store: await HomeLifeStore.open(dbPath) }
}
const jsonObject = z.record(z.string(), z.unknown())

function readDayplanRaw(dbPath: string, date: string): string | undefined {
  const db = openCompanionCoreDb(dbPath)
  try {
    return db.withRead((_db, prepare) => {
      const row = prepare('SELECT payload_json FROM companion_dayplans WHERE date = ?').get(date) as { payload_json?: string } | undefined
      return row?.payload_json
    }, undefined)
  } finally {
    db.close()
  }
}

function readDiaryPayloads(dbPath: string): Record<string, unknown>[] {
  const db = openCompanionCoreDb(dbPath)
  try {
    return db.withRead((_db, prepare) => {
      const rows = prepare('SELECT payload_json FROM companion_diary ORDER BY created_at ASC, rowid ASC').all() as { payload_json: string }[]
      return rows.map(row => jsonObject.parse(JSON.parse(row.payload_json)))
    }, [])
  } finally {
    db.close()
  }
}

function readReviewPayload(dbPath: string, periodKey: string): Record<string, unknown> | undefined {
  const db = openCompanionCoreDb(dbPath)
  try {
    return db.withRead((_db, prepare) => {
      const row = prepare('SELECT payload_json FROM companion_reviews WHERE period_key = ?').get(periodKey) as { payload_json?: string } | undefined
      return row?.payload_json === undefined ? undefined : jsonObject.parse(JSON.parse(row.payload_json))
    }, undefined)
  } finally {
    db.close()
  }
}

function readPromiseRows(dbPath: string): Record<string, unknown>[] {
  const db = openCompanionCoreDb(dbPath)
  try {
    return db.withRead((_db, prepare) => (
      prepare("SELECT * FROM commitments WHERE kind = 'promise' ORDER BY created_at ASC, rowid ASC").all()
    ), [])
  } finally {
    db.close()
  }
}

function readTombstoneCount(dbPath: string): number {
  const db = openCompanionCoreDb(dbPath)
  try {
    return db.withRead((_db, prepare) => {
      const row = prepare("SELECT COUNT(*) AS cnt FROM commitment_tombstones WHERE kind = 'promise'").get() as { cnt?: number } | undefined
      return row?.cnt ?? 0
    }, 0)
  } finally {
    db.close()
  }
}

function readTableSnapshot(dbPath: string, target: 'diary' | 'review' | 'dayplan' | 'schedule'): string {
  if (target === 'schedule') return readKvSnapshot(dbPath, ['schedule'])[0] ?? ''
  if (target === 'dayplan') return readDayplanRaw(dbPath, '2026-11-13') ?? ''
  if (target === 'diary') return JSON.stringify(readDiaryPayloads(dbPath))
  return JSON.stringify(readReviewPayload(dbPath, 'weekly:2026-W46') ?? null)
}

it('rejects a stale owner plan snapshot and an unbased overwrite while allowing a new day', async () => {
  const { dbPath, store } = await fixture()
  const date = '2026-11-15'
  const plan = { kind: 'dayplan' as const, date, title: '原计划', mood: '平静', items: [item('00:00', '24:00')] }
  await store.apply(plan, owner, signal())
  const seen = store.overview(date).today!
  await store.apply({ ...plan, title: '另一个窗口的修改', expected: seen }, owner, signal())
  const before = readDayplanRaw(dbPath, date)
  await expect(store.apply({ ...plan, title: '过期覆盖', expected: seen }, owner, signal())).rejects.toThrow(/changed/)
  await expect(store.apply({ ...plan, title: '没有基线' }, owner, signal())).rejects.toThrow(/changed/)
  expect(readDayplanRaw(dbPath, date)).toBe(before)
  await store.apply({ ...plan, date: '2026-11-16', expected: null }, owner, signal())
  expect(store.overview('2026-11-16').today?.title).toBe('原计划')
})

it.each(['date', 'moodLabel', 'text'] as const)('rejects a diary edit when the original %s changes', async (field) => {
  const { dbPath, store } = await fixture()
  await store.apply({ kind: 'diary', date: '2026-11-13', text: '原正文', moodLabel: '平静' }, owner, signal())
  const original = store.overview('2026-11-13').diary[0]!
  const baseline = { expectedText: original.text, expectedDate: original.date, expectedMoodLabel: original.moodLabel }
  const edit = { kind: 'diary-edit' as const, id: original.id, ...baseline, date: original.date, text: original.text, moodLabel: original.moodLabel }
  const other = field === 'date' ? { date: '2026-11-14' } : field === 'moodLabel' ? { moodLabel: '开心' } : { text: '新正文' }
  await store.apply({ ...edit, ...other }, owner, signal())
  const before = JSON.stringify(readDiaryPayloads(dbPath))
  await expect(store.apply({ ...edit, text: '过期正文' }, owner, signal())).rejects.toThrow(/changed/)
  expect(JSON.stringify(readDiaryPayloads(dbPath))).toBe(before)
})

it('opens empty db read-only, returns independent defaults and writes no rows until mutation', async () => {
  const { root, dbPath, store } = await fixture()
  expect(readKvSnapshot(dbPath, ['life_settings', 'schedule'])).toEqual([undefined, undefined])
  const snapshot = store.overview('2026-12-31')
  expect(snapshot).toMatchObject({ diary: [], reviews: [], promises: [], today: null, tomorrow: null, history: [] })
  expect(snapshot.settings.diaryHour).toBe(23); expect(snapshot.schedule.wakeHour).toBe(8)
  snapshot.settings.diaryHour = 2; snapshot.schedule.blocks[0]!.text = 'changed'
  expect(store.overview('2026-12-31').settings.diaryHour).toBe(23)
  expect(store.overview('2026-12-31').schedule.blocks[0]!.text).not.toBe('changed')
  expect(readKvSnapshot(dbPath, ['life_settings', 'schedule'])).toEqual([undefined, undefined])
  expect(await HomeLifeStore.open(dbPath)).toBeInstanceOf(HomeLifeStore)
  expect((await readdir(root)).filter(name => name.endsWith('.json'))).toEqual([])
})

it('removes only the owner-confirmed diary and review versions atomically in SQLite', async () => {
  const { dbPath, store } = await fixture()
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
  expect((await HomeLifeStore.open(dbPath)).overview(day)).toMatchObject({ diary: [], reviews: [] })
})

it('writes all life domains into avenlo-core.sqlite tables without creating legacy json files', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-31T12:00:00Z'))
  const { root, dbPath, store } = await fixture()
  await store.apply({ kind: 'settings', settings: { diaryHour: 21, dayplanEnabled: false } }, owner, signal())
  await store.apply({ kind: 'diary', date: '2026-12-30', text: '记录选中的一天', moodLabel: '平静' }, alice, signal())
  await store.apply({ kind: 'diary', date: '2026-12-31', text: '手动编辑' }, owner, signal())
  await store.apply({ kind: 'review', period: 'weekly', date: '2027-01-01', text: '跨年复盘' }, alice, signal())
  await store.apply({ kind: 'promise', text: '告诉你结果', dueAt: 1893456000000 }, alice, signal())
  await store.apply({ kind: 'schedule', wakeHour: 8, sleepHour: 23, note: '今天早起' }, owner, signal())
  await store.apply({ kind: 'dayplan', date: '2026-12-31', title: '阅读', mood: '平静', items: [item('09:00', '12:00')] }, owner, signal())
  await store.apply({ kind: 'dayplan', date: '2027-01-01', title: '明天', mood: '', items: [item('09:00', '12:00')] }, owner, signal())

  expect(readDiaryPayloads(dbPath)).toMatchObject([
    { date: '2026-12-30', text: '记录选中的一天', moodLabel: '平静', source: 'root-alice' },
    { date: '2026-12-31', text: '手动编辑', source: 'owner-ui' },
  ])
  expect(readReviewPayload(dbPath, 'weekly:2026-W53')).toMatchObject({
    kind: 'weekly', key: '2026-W53', text: '跨年复盘', meta: { source: 'root-alice', turn: 4 },
  })
  expect(readPromiseRows(dbPath)).toMatchObject([
    { kind: 'promise', text: '告诉你结果', status: 'open', source: 'root-alice', session_id: 'root-alice', due_at: 1893456000000 },
  ])
  const [settingsRaw, scheduleRaw] = readKvSnapshot(dbPath, ['life_settings', 'schedule'])
  expect(JSON.parse(scheduleRaw!)).toMatchObject({ wakeHour: 8, sleepHour: 23, note: '今天早起' })
  expect(JSON.parse(settingsRaw!)).toMatchObject({ diaryHour: 21, dayplanEnabled: false })
  expect(JSON.parse(readDayplanRaw(dbPath, '2026-12-31')!)).toMatchObject({ date: '2026-12-31', title: '阅读' })
  expect((await readdir(root)).filter(name => name.endsWith('.json'))).toEqual([])

  const reopened = await HomeLifeStore.open(dbPath), overview = reopened.overview('2026-12-31')
  expect(overview.today?.title).toBe('阅读'); expect(overview.tomorrow?.title).toBe('明天')
  expect(overview.diary[0]?.date).toBe('2026-12-31'); expect(overview.diary[1]?.date).toBe('2026-12-30')
  expect(overview.reviews[0]?.key).toBe('2026-W53')
  expect(overview.settings.diaryHour).toBe(21); expect(overview.promises[0]?.conversation).toBe('root-alice')
})

it('keeps dayplan metadata fields and preserves existing diary rows when mutating', async () => {
  const { dbPath } = await fixture()
  const db = openCompanionCoreDb(dbPath)
  try {
    db.withImmediateTx((_db, prepare) => {
      prepare('INSERT INTO companion_diary (id, date, created_at, payload_json) VALUES (?, ?, ?, ?)').run(
        'old', '2026-01-01', 1, JSON.stringify({ id: 'old', date: '2026-01-01', text: 'old', moodLabel: '', source: 'manual', createdAt: 1, annotation: 'keep' }),
      )
      prepare(
        `INSERT INTO commitments (id, kind, status, text, normalized_key, source, session_id, due_at, created_at, updated_at, meta_json)
         VALUES ('p-old', 'promise', 'open', 'old', 'old', 'chat', 'root-alice', NULL, 1, 1, ?)`,
      ).run(JSON.stringify({ conversation: 'root-alice', doneAt: 0, remindedAt: 0 }))
      prepare('INSERT INTO companion_dayplans (date, updated_at, payload_json) VALUES (?, ?, ?)').run(
        '2026-01-01', 1, JSON.stringify({ date: '2026-01-01', dayType: '宅家日', hint: '原提示', generatedAt: '2026-01-01T00:00:00.000Z', changes: [{ at: 'then', note: 'old' }], title: 'old', mood: '', items: [item('00:00', '24:00')], source: 'llm' }),
      )
    })
  } finally {
    db.close()
  }
  const store = await HomeLifeStore.open(dbPath)
  await store.apply({ kind: 'diary', date: '2026-01-02', text: 'new' }, owner, signal())
  await expect(store.apply({ kind: 'promise-status', id: 'p-old', status: 'done' }, alice, signal())).rejects.toThrow(/界面点击确认/u)
  await store.apply({ kind: 'promise-status', id: 'p-old', status: 'done' }, owner, signal())
  await store.apply({ kind: 'dayplan', date: '2026-01-01', title: 'new', expected: await store.readDayPlan('2026-01-01', signal()), mood: '', items: [item('00:00', '24:00')] }, owner, signal())
  expect(readDiaryPayloads(dbPath)[0]).toHaveProperty('annotation', 'keep')
  expect(readPromiseRows(dbPath)[0]).toMatchObject({ id: 'p-old', status: 'done' })
  expect(readTombstoneCount(dbPath)).toBe(1)
  expect(JSON.parse(readDayplanRaw(dbPath, '2026-01-01')!)).toMatchObject({ dayType: '宅家日', hint: '原提示', changes: [{ at: 'then', note: 'old' }], source: 'owner-ui', title: 'new' })
})

it('records source and blocks cross-session replacement of schedule and dayplans unless the owner or Host authorizes it', async () => {
  const { dbPath, store } = await fixture()
  const schedule: LifeCommand = { kind: 'schedule', wakeHour: 8, sleepHour: 23, note: 'a' }
  const plan: LifeCommand = { kind: 'dayplan', date: '2026-11-13', title: 'a', mood: '', items: [item('00:00', '24:00')] }
  await store.apply({ ...schedule, blocks: [{ start: 9, end: 10, text: 'alice-private-block' }] }, alice, signal())
  await store.apply(plan, alice, signal())
  const previousPlan = jsonObject.parse(JSON.parse(readDayplanRaw(dbPath, '2026-11-13')!))
  previousPlan.dayType = 'alice-private-type'; previousPlan.hint = 'alice-private-hint'; previousPlan.changes = [{ at: 'then', note: 'alice-private-change' }]; previousPlan.extra = 'alice-private-extra'
  const db = openCompanionCoreDb(dbPath)
  try {
    db.withImmediateTx((_db, prepare) => {
      prepare('UPDATE companion_dayplans SET payload_json = ? WHERE date = ?').run(JSON.stringify(previousPlan), '2026-11-13')
    })
  } finally {
    db.close()
  }
  const beforeSchedule = readKvSnapshot(dbPath, ['schedule'])[0]!, beforePlan = readDayplanRaw(dbPath, '2026-11-13')!
  expect(JSON.parse(beforeSchedule)).toHaveProperty('source', 'root-alice')
  expect(JSON.parse(beforePlan)).toHaveProperty('source', 'root-alice')
  await expect(store.apply({ ...schedule, note: 'b' }, bob, signal())).rejects.toThrow()
  await expect(store.apply({ ...plan, title: 'b' }, bob, signal())).rejects.toThrow()
  expect(readKvSnapshot(dbPath, ['schedule'])[0]).toBe(beforeSchedule); expect(readDayplanRaw(dbPath, '2026-11-13')).toBe(beforePlan)
  const approvedView = (await HomeLifeStore.open(dbPath)).overview('2026-11-13')
  await store.apply({ ...schedule, note: 'approved' }, { ...bob, approvedOverwrite: true, expected: { kind: 'schedule', value: approvedView.schedule } }, signal())
  await store.apply({ ...plan, title: 'approved' }, { ...bob, approvedOverwrite: true, expected: { kind: 'dayplan', date: '2026-11-13', value: approvedView.today } }, signal())
  const approvedSchedule = jsonObject.parse(JSON.parse(readKvSnapshot(dbPath, ['schedule'])[0]!))
  const approvedPlan = jsonObject.parse(JSON.parse(readDayplanRaw(dbPath, '2026-11-13')!))
  expect(approvedSchedule.source).toBe('root-bob'); expect(approvedSchedule.blocks).toEqual([])
  expect(JSON.stringify(approvedSchedule)).not.toContain('alice-private')
  expect(approvedPlan).toMatchObject({ source: 'root-bob', dayType: '', hint: '', changes: [] })
  expect(JSON.stringify(approvedPlan)).not.toContain('alice-private')
  await store.apply({ ...schedule, note: 'owner' }, owner, signal())
  await store.apply({ ...plan, title: 'owner', expected: await store.readDayPlan(plan.date, signal()) }, owner, signal())
  await expect(store.apply(schedule, bob, signal())).rejects.toThrow()
  await expect(store.apply(plan, bob, signal())).rejects.toThrow()
  const reopened = await HomeLifeStore.open(dbPath)
  expect(reopened.overview('2026-11-13').schedule.source).toBe('owner-ui')
  expect(reopened.overview('2026-11-13').today?.source).toBe('owner-ui')
})

it('limits review counts to the Session and does not transfer prior metadata on approved cross-source replacement', async () => {
  const { dbPath, store } = await fixture()
  await store.apply({ kind: 'diary', date: '2026-11-13', text: 'alice-day' }, alice, signal())
  await store.apply({ kind: 'diary', date: '2026-11-13', text: 'bob-day' }, bob, signal())
  const review: LifeCommand = { kind: 'review', period: 'daily', date: '2026-11-13', text: 'alice-review' }
  await store.apply(review, alice, signal())
  const key = 'daily:2026-11-13'
  const previous = readReviewPayload(dbPath, key)!
  const meta = jsonObject.parse(previous.meta)
  expect(meta.count).toBe(1)
  const db = openCompanionCoreDb(dbPath)
  try {
    db.withImmediateTx((_db, prepare) => {
      prepare('UPDATE companion_reviews SET payload_json = ? WHERE period_key = ?').run(
        JSON.stringify({ ...previous, meta: { ...meta, private: 'alice-private-meta' }, extra: 'alice-private-extra' }),
        key,
      )
    })
  } finally {
    db.close()
  }
  await expect(store.apply({ ...review, text: 'bob-review' }, bob, signal())).rejects.toThrow()
  const approvedReview = (await HomeLifeStore.open(dbPath)).overview('2026-11-13').reviews[0] ?? null
  await store.apply({ ...review, text: 'bob-review' }, { ...bob, approvedOverwrite: true, expected: { kind: 'review', period: 'daily', key: '2026-11-13', value: approvedReview } }, signal())
  const result = readReviewPayload(dbPath, key)
  expect(result).toMatchObject({ text: 'bob-review', meta: { count: 1, source: 'root-bob' } })
  expect(JSON.stringify(result)).not.toContain('alice-private')
})

it('edits the existing diary entry with source ownership and an exact original-text CAS', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
  const { dbPath, store } = await fixture()
  await store.apply({ kind: 'diary', date: '2026-11-12', text: '初稿', moodLabel: '平静' }, alice, signal())
  const initial = store.overview('2026-11-12').diary[0]!
  const edit: LifeCommand = { kind: 'diary-edit', id: initial.id, expectedText: '初稿', expectedDate: initial.date, expectedMoodLabel: initial.moodLabel, date: '2026-11-13', text: '修订稿', moodLabel: '开心' }
  await expect(store.apply(edit, bob, signal())).rejects.toThrow()
  clock.mockReturnValue(1_700_000_001_000)
  await store.apply(edit, owner, signal())
  const diary = (await HomeLifeStore.open(dbPath)).overview('2026-11-13').diary
  expect(diary).toHaveLength(1)
  expect(diary[0]).toMatchObject({ id: initial.id, createdAt: initial.createdAt, source: 'root-alice', date: '2026-11-13', text: '修订稿', moodLabel: '开心' })
  const saved = JSON.stringify(readDiaryPayloads(dbPath))
  await expect(store.apply({ ...edit, text: '过期覆盖' }, alice, signal())).rejects.toThrow()
  await expect(store.apply({ ...edit, id: 'missing', expectedText: '修订稿' }, owner, signal())).rejects.toThrow()
  const missingExpectation = { kind: 'diary-edit', id: initial.id, date: '2026-11-13', text: '绕过CAS' }
  await expect(Reflect.apply(store.apply.bind(store), undefined, [missingExpectation, owner, signal()])).rejects.toThrow()
  expect(JSON.stringify(readDiaryPayloads(dbPath))).toBe(saved)
  await store.apply({ kind: 'diary-edit', id: initial.id, expectedText: '修订稿', date: '2026-11-13', text: '再次修订' }, alice, signal())
  expect(store.overview('2026-11-13').diary[0]).toMatchObject({ id: initial.id, createdAt: initial.createdAt, text: '再次修订', moodLabel: '开心' })
})

it('retains explicit day type and hint while rejecting invalid fields and isolating approved replacements', async () => {
  const { dbPath, store } = await fixture()
  const plan: LifeCommand = { kind: 'dayplan', date: '2026-11-13', title: '原日程', mood: '', items: [item('00:00', '24:00')], dayType: '宅家日', hint: ' 安静的一天 ' }
  await store.apply(plan, alice, signal())
  expect(JSON.parse(readDayplanRaw(dbPath, '2026-11-13')!)).toMatchObject({ dayType: '宅家日', hint: ' 安静的一天 ' })
  await store.apply({ kind: 'dayplan', date: '2026-11-13', title: '同源编辑', mood: '', items: [item('00:00', '24:00')] }, alice, signal())
  expect(JSON.parse(readDayplanRaw(dbPath, '2026-11-13')!)).toMatchObject({ dayType: '宅家日', hint: ' 安静的一天 ' })
  const saved = readDayplanRaw(dbPath, '2026-11-13')
  await expect(Reflect.apply(store.apply.bind(store), undefined, [{ ...plan, hint: 1 }, alice, signal()])).rejects.toThrow()
  await expect(store.apply({ ...plan, dayType: 'x'.repeat(81) }, alice, signal())).rejects.toThrow()
  expect(readDayplanRaw(dbPath, '2026-11-13')).toBe(saved)
  await store.apply({ ...plan, title: '另一会话', dayType: '散步日', hint: '新提示' }, { ...bob, approvedOverwrite: true, expected: { kind: 'dayplan', date: '2026-11-13', value: store.overview('2026-11-13').today } }, signal())
  expect(JSON.parse(readDayplanRaw(dbPath, '2026-11-13')!)).toMatchObject({ source: 'root-bob', dayType: '散步日', hint: '新提示' })
})

it('advances evolvedAt on model schedule changes and only updatedAt on human saves', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
  const { dbPath, store } = await fixture()
  const schedule: LifeCommand = { kind: 'schedule', wakeHour: 9, sleepHour: 1, note: '模型演化' }
  await store.apply(schedule, alice, signal())
  expect(JSON.parse(readKvSnapshot(dbPath, ['schedule'])[0]!)).toMatchObject({ evolvedAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000 })
  clock.mockReturnValue(1_700_000_001_000)
  await store.apply({ ...schedule, note: '主人修改' }, owner, signal())
  expect(JSON.parse(readKvSnapshot(dbPath, ['schedule'])[0]!)).toMatchObject({ source: 'owner-ui', evolvedAt: 1_700_000_000_000, updatedAt: 1_700_000_001_000 })
  clock.mockReturnValue(1_700_000_002_000)
  await store.apply({ ...schedule, note: '批准后重新演化' }, { ...bob, approvedOverwrite: true, expected: { kind: 'schedule', value: store.overview('2026-11-13').schedule } }, signal())
  expect(JSON.parse(readKvSnapshot(dbPath, ['schedule'])[0]!)).toMatchObject({ source: 'root-bob', evolvedAt: 1_700_000_002_000, updatedAt: 1_700_000_002_000 })
})

it('does not let a model silently overwrite plans with unknown source', async () => {
  const { dbPath } = await fixture()
  const db = openCompanionCoreDb(dbPath)
  try {
    db.withImmediateTx((_db, prepare) => {
      prepare('INSERT INTO companion_dayplans (date, updated_at, payload_json) VALUES (?, ?, ?)').run(
        '2026-11-13', 1, JSON.stringify({ date: '2026-11-13', dayType: '', hint: '', generatedAt: '', changes: [], title: 'legacy', mood: '', items: [item('00:00', '24:00')] }),
      )
    })
  } finally {
    db.close()
  }
  const store = await HomeLifeStore.open(dbPath)
  await expect(store.apply({ kind: 'dayplan', date: '2026-11-13', title: 'new', mood: '', items: [item('00:00', '24:00')] }, alice, signal())).rejects.toThrow()
  expect(JSON.parse(readDayplanRaw(dbPath, '2026-11-13')!)).toMatchObject({ title: 'legacy' })
})

it('locks promise settlement/removal to human owner, supports undoing to pending, and stores verified non-isolated AI promises globally', async () => {
  const { dbPath, store } = await fixture()
  await store.apply({ kind: 'promise', text: '同一件事' }, alice, signal())
  await store.apply({ kind: 'promise', text: '同一件事' }, alice, signal())
  await store.apply({ kind: 'promise', text: '同一件事' }, bob, signal())
  const [first, second] = store.overview('2026-01-01').promises
  expect(first).toBeDefined(); expect(second).toBeDefined(); expect(store.overview('2026-01-01').promises).toHaveLength(2)

  // Non-human sessions (even the creator) cannot settle or remove promises
  await expect(store.apply({ kind: 'promise-status', id: second!.id, status: 'done' }, alice, signal())).rejects.toThrow(/界面点击确认/u)
  await expect(store.apply({ kind: 'promise-status', id: first!.id, status: 'done' }, alice, signal())).rejects.toThrow(/界面点击确认/u)
  await expect(store.apply({ kind: 'promise-remove', id: first!.id }, alice, signal())).rejects.toThrow(/界面点击确认/u)

  // Human owner can mark done, undo back to pending (clearing doneAt/resolvedAt/tombstone), re-mark done, and remove
  await store.apply({ kind: 'promise-status', id: first!.id, status: 'done' }, owner, signal())
  let reopened = await HomeLifeStore.open(dbPath)
  const settled = reopened.overview('2026-01-01').promises[0]
  expect(settled?.status).toBe('done')
  expect(typeof settled?.doneAt).toBe('number')
  expect(settled?.doneAt).toBeGreaterThan(0)
  expect(readTombstoneCount(dbPath)).toBe(1)

  const undoCommand: LifeCommand = { kind: 'promise-status', id: first!.id, status: 'pending' }
  await store.apply(undoCommand, owner, signal())
  reopened = await HomeLifeStore.open(dbPath)
  const undone = reopened.overview('2026-01-01').promises.find(value => value.id === first!.id)
  expect(undone?.status).toBe('pending')
  expect(undone?.doneAt).toBe(0)
  expect(undone?.resolvedAt).toBeUndefined()
  expect(readTombstoneCount(dbPath)).toBe(0)

  await store.apply({ kind: 'promise-status', id: first!.id, status: 'done' }, owner, signal())
  expect(readTombstoneCount(dbPath)).toBe(1)
  await store.apply({ kind: 'promise-remove', id: second!.id }, owner, signal())
  reopened = await HomeLifeStore.open(dbPath)
  expect(reopened.overview('2026-01-01').promises.map(value => value.id)).toEqual([first!.id])
  expect(readTombstoneCount(dbPath)).toBe(2)

  // Verified non-isolated AI tool promises are stored globally; isolated sessions remain session-scoped
  await store.apply({ kind: 'promise', text: '全端可见的AI工具约定' }, { human: false, sessionId: 'root-global', verifiedNonIsolatedRoot: true }, signal())
  await store.apply({ kind: 'promise', text: '隔离会话约定' }, { human: false, sessionId: 'root-incog', isolatedRoot: true }, signal())
  reopened = await HomeLifeStore.open(dbPath)
  const globalAi = reopened.overview('2026-01-01').promises.find(value => value.text === '全端可见的AI工具约定')
  const isolatedAi = reopened.overview('2026-01-01').promises.find(value => value.text === '隔离会话约定')
  expect(globalAi).toMatchObject({ conversation: '', source: 'desktop_owner_chat', status: 'pending' })
  expect(isolatedAi).toMatchObject({ conversation: 'root-incog', source: 'root-incog', status: 'pending' })
})

it('rejects overlong and invalid commands before touching existing data', async () => {
  const { dbPath, store } = await fixture()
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
  expect(readDiaryPayloads(dbPath)).toEqual([])
  expect(readKvSnapshot(dbPath, ['life_settings', 'schedule'])).toEqual([undefined, undefined])
  await store.apply({ kind: 'diary', date: '2026-11-13', text: '😀'.repeat(2000) }, owner, signal())
  expect(readDiaryPayloads(dbPath)[0]).toMatchObject({ text: '😀'.repeat(2000) })
})

it('fails closed on corrupt data at open and before mutation without overwriting it', async () => {
  const { dbPath, store } = await fixture()
  for (const damaged of ['{broken', JSON.stringify({ id: 'bad', date: 'invalid-date', text: 'x', moodLabel: '', source: 'owner-ui', createdAt: 1 })]) {
    const db = openCompanionCoreDb(dbPath)
    try {
      db.withImmediateTx((_db, prepare) => {
        prepare('DELETE FROM companion_diary').run()
        prepare('INSERT INTO companion_diary (id, date, created_at, payload_json) VALUES (?, ?, ?, ?)').run('bad', '2026-11-13', 1, damaged)
      })
    } finally {
      db.close()
    }
    await expect(HomeLifeStore.open(dbPath)).rejects.toThrow()
    await expect(store.apply({ kind: 'diary', date: '2026-11-13', text: 'new' }, owner, signal())).rejects.toThrow()
    expect(store.overview('2026-11-13').diary).toEqual([])
  }
})

it('accepts reference review scalar metadata but rejects nested metadata at the persistence boundary', async () => {
  const { dbPath } = await fixture()
  const reviewRow = { kind: 'daily', key: '2026-11-13', text: 'review', createdAt: 1, meta: { source: 'root-alice', count: 0, checked: true, legacy: null } }
  const db = openCompanionCoreDb(dbPath)
  try {
    db.withImmediateTx((_db, prepare) => {
      prepare('INSERT INTO companion_reviews (period_key, payload_json) VALUES (?, ?)').run('daily:2026-11-13', JSON.stringify(reviewRow))
    })
  } finally {
    db.close()
  }
  const store = await HomeLifeStore.open(dbPath)
  expect(store.overview('2026-11-13').reviews[0]?.meta).toEqual({ source: 'root-alice', count: 0, checked: true, legacy: null })
  await store.apply({ kind: 'review', period: 'daily', date: '2026-11-13', text: 'updated' }, alice, signal())
  expect(readReviewPayload(dbPath, 'daily:2026-11-13')?.meta).toMatchObject({ checked: true, legacy: null })
  const damaged = JSON.stringify({ ...reviewRow, meta: { nested: { x: 1 } } })
  const db2 = openCompanionCoreDb(dbPath)
  try {
    db2.withImmediateTx((_db, prepare) => {
      prepare('UPDATE companion_reviews SET payload_json = ? WHERE period_key = ?').run(damaged, 'daily:2026-11-13')
    })
  } finally {
    db2.close()
  }
  await expect(HomeLifeStore.open(dbPath)).rejects.toThrow()
  await expect(store.apply({ kind: 'review', period: 'daily', date: '2026-11-13', text: 'must not save' }, alice, signal())).rejects.toThrow()
})

it('serializes same-instance and cross-instance writes via SQLite transactions and waits for idle', async () => {
  const { dbPath, store } = await fixture(), other = await HomeLifeStore.open(dbPath)
  await Promise.all([
    store.apply({ kind: 'diary', date: '2026-11-13', text: 'a' }, alice, signal()),
    store.apply({ kind: 'diary', date: '2026-11-13', text: 'b' }, alice, signal()),
    other.apply({ kind: 'diary', date: '2026-11-13', text: 'c' }, bob, signal()),
  ])
  await store.idle(); await other.idle()
  const reopened = await HomeLifeStore.open(dbPath)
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

it('cancels a pre-aborted write without modifying SQLite or publishing a new snapshot', async () => {
  const { dbPath, store } = await fixture()
  await store.apply({ kind: 'diary', date: '2026-11-13', text: 'original' }, owner, signal())
  const before = JSON.stringify(readDiaryPayloads(dbPath))
  const controller = new AbortController()
  controller.abort()
  await expect(store.apply({ kind: 'diary', date: '2026-11-13', text: 'cancelled' }, owner, controller.signal)).rejects.toBeDefined()
  await store.idle()
  expect(JSON.stringify(readDiaryPayloads(dbPath))).toBe(before)
  expect(store.overview('2026-11-13').diary.map(value => value.text)).toEqual(['original'])
})

type GenerationCase = {
  seed: LifeCommand
  edit: LifeCommand
  generated: LifeCommand
  target: 'diary' | 'review' | 'dayplan' | 'schedule'
  expected: (overview: LifeOverview) => GenerationExpected
}

const generationCases: GenerationCase[] = [
  {
    seed: { kind: 'diary', date: '2026-11-13', text: '最初的日记' },
    edit: { kind: 'diary', date: '2026-11-13', text: '主人追加的日记' },
    generated: { kind: 'diary', date: '2026-11-13', text: '模型生成的日记' },
    target: 'diary', expected: view => ({ kind: 'diary', date: '2026-11-13', entries: view.diary }),
  },
  {
    seed: { kind: 'review', period: 'weekly', date: '2026-11-13', text: '最初的周复盘' },
    edit: { kind: 'review', period: 'weekly', date: '2026-11-14', text: '主人修改的同一周' },
    generated: { kind: 'review', period: 'weekly', date: '2026-11-13', text: '模型生成的周复盘' },
    target: 'review', expected: view => ({ kind: 'review', period: 'weekly', key: '2026-W46', value: view.reviews[0] ?? null }),
  },
  {
    seed: { kind: 'dayplan', date: '2026-11-13', title: '最初的日程', mood: '', items: [item('00:00', '24:00')] },
    edit: { kind: 'dayplan', date: '2026-11-13', title: '主人修改的日程', mood: '', items: [item('00:00', '24:00')] },
    generated: { kind: 'dayplan', date: '2026-11-13', title: '模型生成的日程', mood: '', items: [item('00:00', '24:00')] },
    target: 'dayplan', expected: view => ({ kind: 'dayplan', date: '2026-11-13', value: view.today }),
  },
  {
    seed: { kind: 'schedule', wakeHour: 9, sleepHour: 1, note: '最初的作息' },
    edit: { kind: 'schedule', wakeHour: 8, sleepHour: 23, note: '主人修改的作息' },
    generated: { kind: 'schedule', wakeHour: 7, sleepHour: 23, note: '模型生成的作息' },
    target: 'schedule', expected: view => ({ kind: 'schedule', value: view.schedule }),
  },
]

it.each(generationCases)('compares the $target generation snapshot inside the SQLite transaction', async (test) => {
  const { dbPath, store } = await fixture()
  await store.apply(test.seed, owner, signal())
  const expected = test.expected(store.overview('2026-11-13'))
  const other = await HomeLifeStore.open(dbPath)
  await other.apply(test.edit.kind === 'dayplan' ? { ...test.edit, expected: await other.readDayPlan(test.edit.date, signal()) } : test.edit, owner, signal())
  const before = readTableSnapshot(dbPath, test.target)
  await expect(store.apply(test.generated, { ...bob, approvedOverwrite: true, expected }, signal())).rejects.toThrow(/changed/i)
  expect(readTableSnapshot(dbPath, test.target)).toBe(before)
})

it.each(generationCases)('accepts the unchanged $target snapshot, preserving real Session source', async (test) => {
  const { dbPath, store } = await fixture()
  await store.apply(test.seed, owner, signal())
  const expected = test.expected(store.overview('2026-11-13'))
  await store.apply(test.generated, { ...bob, approvedOverwrite: true, expected }, signal())
  const reopened = await HomeLifeStore.open(dbPath), view = reopened.overview('2026-11-13')
  if (test.generated.kind === 'diary') expect(view.diary[0]).toMatchObject({ text: test.generated.text, source: 'root-bob' })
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

it('re-reads externally updated schedule from SQLite before committing an approved overwrite', async () => {
  const { dbPath, store } = await fixture()
  await store.apply({ kind: 'schedule', wakeHour: 9, sleepHour: 1, note: '点击前' }, owner, signal())
  const expected: GenerationExpected = { kind: 'schedule', value: store.overview('2026-11-13').schedule }
  const current = jsonObject.parse(JSON.parse(readKvSnapshot(dbPath, ['schedule'])[0]!))
  writeRawKv(dbPath, 'schedule', JSON.stringify({ ...current, note: '锁等待期间主人修改', source: 'owner-ui' }))
  await expect(store.apply({ kind: 'schedule', wakeHour: 7, sleepHour: 23, note: '不能覆盖' }, { ...bob, approvedOverwrite: true, expected }, signal())).rejects.toThrow(/changed/i)
  expect(jsonObject.parse(JSON.parse(readKvSnapshot(dbPath, ['schedule'])[0]!)).note).toBe('锁等待期间主人修改')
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

it('reads complete future and terminal-date plans from SQLite without creating missing plans', async () => {
  const { dbPath, store } = await fixture()
  expect(await store.readDayPlan('9999-12-31', signal())).toBeNull()
  expect(readDayplanRaw(dbPath, '9999-12-31')).toBeUndefined()
  const other = await HomeLifeStore.open(dbPath)
  await other.apply({ kind: 'dayplan', date: '9999-12-31', title: '历法末日', mood: '', hint: '完整提示', items: [item('00:00', '24:00')] }, owner, signal())
  const seen = await store.readDayPlan('9999-12-31', signal())
  expect(seen).toMatchObject({ date: '9999-12-31', title: '历法末日', hint: '完整提示', source: 'owner-ui' })
  expect(other.overview('9999-12-31').tomorrow).toBeNull()
  await store.apply({ kind: 'dayplan', date: '9999-12-31', title: '用户更正', mood: '', items: [item('00:00', '24:00')], expected: seen }, owner, signal())
  expect((await store.readDayPlan('9999-12-31', signal()))?.title).toBe('用户更正')
  expect(seen?.title).toBe('历法末日')
  await expect(store.readDayPlan('../outside', signal())).rejects.toThrow()
})

it('never mutates in-memory mirrors (settings, diary, reviews, promises, schedule, plans) when SQLite COMMIT throws', async () => {
  const { dbPath, store } = await fixture()
  const day = '2026-11-13'
  await store.apply({ kind: 'settings', settings: { diaryEnabled: true, moodEnabled: true } }, owner, signal())
  await store.apply({ kind: 'diary', date: day, text: '初始日记', moodLabel: '平静' }, owner, signal())
  await store.apply({ kind: 'review', period: 'daily', date: day, text: '初始复盘' }, owner, signal())
  await store.apply({ kind: 'promise', text: '初始约定', dueAt: 0 }, owner, signal())
  await store.apply({ kind: 'schedule', wakeHour: 8, sleepHour: 23, note: '初始作息' }, owner, signal())
  await store.apply({ kind: 'dayplan', date: day, title: '初始日程', mood: '平静', items: [item('09:00', '10:00')] }, owner, signal())

  const beforeOverview = store.overview(day)
  const existingDiary = beforeOverview.diary[0]!
  const existingReview = beforeOverview.reviews[0]!
  const existingPromise = beforeOverview.promises[0]!

  // Simulate SQLite COMMIT failure AFTER the transaction callback executes
  const internalDb = openCompanionCoreDb(dbPath)
  const failCommitDb = Object.create(internalDb) as typeof internalDb
  failCommitDb.withImmediateTx = fn =>
    internalDb.withImmediateTx((rawDb, prepare) => {
      fn(rawDb, prepare)
      throw new Error('SQLITE_IOERR: simulated COMMIT failure')
    })
  const guardedStore = await HomeLifeStore.open(failCommitDb)
  try {
    expect(guardedStore.overview(day)).toEqual(beforeOverview)

    await expect(
      guardedStore.apply({ kind: 'settings', settings: { diaryEnabled: false } }, owner, signal()),
    ).rejects.toThrow(/simulated COMMIT failure/iu)
    await expect(
      guardedStore.apply({ kind: 'diary', date: day, text: '提交失败日记' }, owner, signal()),
    ).rejects.toThrow(/simulated COMMIT failure/iu)
    await expect(
      guardedStore.apply({ kind: 'diary-edit', id: existingDiary.id, date: day, text: '提交失败编辑', expectedText: existingDiary.text }, owner, signal()),
    ).rejects.toThrow(/simulated COMMIT failure/iu)
    await expect(
      guardedStore.apply({ kind: 'review', period: 'daily', date: day, text: '提交失败复盘' }, owner, signal()),
    ).rejects.toThrow(/simulated COMMIT failure/iu)
    await expect(
      guardedStore.apply({ kind: 'promise', text: '提交失败约定', dueAt: 0 }, owner, signal()),
    ).rejects.toThrow(/simulated COMMIT failure/iu)
    await expect(
      guardedStore.apply({ kind: 'promise-status', id: existingPromise.id, status: 'done' }, owner, signal()),
    ).rejects.toThrow(/simulated COMMIT failure/iu)
    await expect(
      guardedStore.apply({ kind: 'schedule', wakeHour: 6, sleepHour: 22, note: '提交失败作息' }, owner, signal()),
    ).rejects.toThrow(/simulated COMMIT failure/iu)
    await expect(
      guardedStore.apply({ kind: 'dayplan', date: day, title: '提交失败日程', mood: '慌', items: [item('10:00', '11:00')], expected: beforeOverview.today }, owner, signal()),
    ).rejects.toThrow(/simulated COMMIT failure/iu)
    await expect(
      guardedStore.removeHistory({ kind: 'diary', entry: existingDiary }, signal()),
    ).rejects.toThrow(/simulated COMMIT failure/iu)
    await expect(
      guardedStore.removeHistory({ kind: 'review', entry: existingReview }, signal()),
    ).rejects.toThrow(/simulated COMMIT failure/iu)
    await expect(
      guardedStore.recordVoicePromise({ text: '提交失败语音承诺', sessionId: 'root-voice' }, signal()),
    ).rejects.toThrow(/simulated COMMIT failure/iu)

    // In-memory mirrors MUST remain byte-for-byte identical to pre-failure state AND SQLite!
    expect(guardedStore.overview(day)).toEqual(beforeOverview)
    const reopened = await HomeLifeStore.open(dbPath)
    expect(reopened.overview(day)).toEqual(beforeOverview)
    reopened.dispose()
  } finally {
    guardedStore.dispose()
    internalDb.close()
  }
})
