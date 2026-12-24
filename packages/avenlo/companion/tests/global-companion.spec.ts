import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CompanionStore } from '../src/store.ts'
import { readKvSnapshot, seedPersonaKv, writeRawKv } from './fixtures/sqlite-test-helpers.ts'

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  closeAllCompanionCoreDbs()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
async function fixture(neutral = false) {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-global-companion-')); roots.push(root)
  const path = join(root, 'avenlo-core.sqlite')
  if (neutral) {
    seedPersonaKv(path, {
      name: 'Avenlo', description: '', growthEnabled: true,
      style: { length: 'normal', sass: 0, cute: 0, action: 0, swearLevel: 'off', swearWords: [], filler: false, selfMock: false, custom: '' },
    })
  }
  return { path, store: await CompanionStore.open(path) }
}

it('settles six-hour decay on restart without moving the stored event timestamp on reads', async () => {
  const start = 1_800_000_000_000, clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  const { path, store } = await fixture(), session = SessionId('root-a')
  await store.attachSession(session)
  await store.setMood(session, { label: '振奋', deltas: { energy: 0.5 }, reason: '完成当前任务' })
  clock.mockReturnValue(start + 6 * 3_600_000)
  const reopened = await CompanionStore.open(path)
  expect(reopened.snapshot().mood.current.energy).toBeCloseTo(0.75)
  expect(reopened.snapshot().mood.updatedAt).toBe(start)
  reopened.snapshot(); reopened.snapshot()
  clock.mockReturnValue(start + 12 * 3_600_000)
  expect(reopened.snapshot().mood.current.energy).toBeCloseTo(0.625)
  clock.mockReturnValue(start + 24 * 3_600_000)
  const afterDay = reopened.snapshot().mood
  clock.mockReturnValue(start + 25 * 3_600_000)
  expect(reopened.snapshot().mood).toEqual(afterDay)
  expect(afterDay.label).toBe('平静')
  expect(afterDay.reason).toMatch(/时间回落/)
})

it('settles concurrent root events on the latest durable value and increments its own event number', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
  const { path, store } = await fixture(), a = SessionId('a'), b = SessionId('b')
  await store.attachSession(a); await store.attachSession(b)
  await Promise.all([
    store.setMood(a, { deltas: { energy: 0.1 }, reason: 'a' }),
    store.setMood(b, { deltas: { energy: 0.2 }, reason: 'b' }),
  ])
  expect(store.snapshot().mood.current.energy).toBeCloseTo(0.8)
  expect(store.snapshot().mood.lastSource).toEqual({ sessionId: b, eventNo: 2 })
  expect((await CompanionStore.open(path)).snapshot().mood.lastSource?.eventNo).toBe(2)
})

it('defaults growth on, migrates missing flags and respects explicit user off', async () => {
  const { path, store } = await fixture()
  expect(store.persona().growthEnabled).toBe(true)
  expect(store.snapshot().growthEnabled).toBe(true)
  const initialGrowth = store.persona().growth
  await store.addGrowth({ text: '表达更简洁', source: '用户当前输入' })
  await store.setGrowthEnabled(false)
  expect(store.snapshot().growthEnabled).toBe(false)
  expect(store.snapshot().growth).toEqual([])
  await expect(store.addGrowth({ text: '隐藏时不新增', source: '当前输入' })).rejects.toThrow(/disabled/)
  expect(store.persona().growth).toHaveLength(initialGrowth.length + 1)
  expect(store.persona().growth.slice(0, initialGrowth.length)).toEqual(initialGrowth)
  expect((await CompanionStore.open(path)).persona().growthEnabled).toBe(false)
  const [rawOld] = readKvSnapshot(path, ['persona_base'])
  const old = JSON.parse(rawOld!) as { persona: { growthEnabled?: boolean } }
  delete old.persona.growthEnabled
  writeRawKv(path, 'persona_base', JSON.stringify(old))
  const migrated = await CompanionStore.open(path)
  expect(migrated.persona().growthEnabled).toBe(true)
  await migrated.updatePersona({ name: '迁移后' })
  const [rawAfter] = readKvSnapshot(path, ['persona_base'])
  expect(JSON.parse(rawAfter!)).toMatchObject({ persona: { growthEnabled: true } })
})

it('rejects oversized posture without changing either posture or global state', async () => {
  const { store } = await fixture(), session = SessionId('root')
  await store.attachSession(session)
  await store.setPosture(session, { label: '认真', constraints: ['简洁'] })
  const before = store.snapshot(session)
  const persona = store.persona()
  await expect(store.setPosture(session, { label: '汉'.repeat(600), constraints: [] })).rejects.toThrow(/byte|字节|上限/)
  expect(store.snapshot(session).posture).toEqual(before.posture)
  expect(store.persona()).toEqual(persona)
})

it('reserves the complete future decay projection before committing a near-budget persona', async () => {
  const start = 1_800_000_000_000, clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  const { path } = await fixture(true), store = await CompanionStore.open(path, { maxSnapshotBytes: 1200 }), session = SessionId('budget-root')
  await store.attachSession(session)
  await store.setMood(session, { label: '振奋', deltas: { energy: .4 }, reason: '事件：' + 'x'.repeat(100) })
  const bytes = Buffer.byteLength(JSON.stringify({ domain: 'avenlo-companion', scope: { kind: 'global' }, value: store.snapshot() }))
  const before = store.persona(), filler = 1200 - bytes
  expect(filler).toBeGreaterThan(200)
  await expect(store.updatePersona({ description: 'x'.repeat(filler) })).rejects.toThrow(/byte|字节|上限/)
  expect(store.persona()).toEqual(before)
  // Select the actual accepted edge now that both three-axis projections share this budget.
  let low = 0, high = filler
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    try { store.previewPersona({ description: 'x'.repeat(mid) }); low = mid }
    catch (error) {
      if (!(error instanceof Error) || !error.message.includes('complete domain')) throw error
      high = mid - 1
    }
  }
  expect(low).toBeGreaterThan(0)
  await store.updatePersona({ description: 'x'.repeat(low) })
  clock.mockReturnValue(start + 1)
  expect(Buffer.byteLength(JSON.stringify({ domain: 'avenlo-companion', scope: { kind: 'global' }, value: store.snapshot() }))).toBeLessThanOrEqual(1200)
})
