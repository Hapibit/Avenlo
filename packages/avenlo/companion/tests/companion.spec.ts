import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CompanionStore } from '../src/store.ts'
import { readKvSnapshot, seedPersonaKv, writeRawKv } from './fixtures/sqlite-test-helpers.ts'

const directories: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  closeAllCompanionCoreDbs()
  for (const path of directories.splice(0)) {
    if (!resolve(path).startsWith(resolve(tmpdir()) + sep + 'avenlo-companion-')) throw new Error('unexpected cleanup path')
    await rm(path, { recursive: true, force: true })
  }
})
async function fixture(maxSnapshotBytes?: number) {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-'))
  directories.push(root)
  const path = join(root, 'avenlo', 'avenlo-core.sqlite')
  if (maxSnapshotBytes !== undefined) {
    seedPersonaKv(path, {
      name: 'Avenlo', description: '', growthEnabled: true,
      style: { length: 'normal', sass: 0, cute: 0, action: 0, swearLevel: 'off', swearWords: [], filler: false, selfMock: false, custom: '' },
    })
  }
  return { path, store: await CompanionStore.open(path, maxSnapshotBytes === undefined ? {} : { maxSnapshotBytes }) }
}

it('persists the one product persona while leaving mood and memories out of that durable record', async () => {
  const { store, path } = await fixture()
  await store.updatePersona({ name: '小鱼', description: '一起探索与完成工作，尊重用户选择。', style: { sass: 2, cute: 1, length: 'short' } })
  expect(store.persona().name).toBe('小鱼')
  expect(store.persona().style.swearLevel).toBe('off')
  const reopened = await CompanionStore.open(path)
  expect(reopened.persona()).toEqual(store.persona())
  const [rawBase] = readKvSnapshot(path, ['persona_base'])
  const disk: unknown = JSON.parse(rawBase!)
  expect(disk).not.toHaveProperty('mood')
  expect(disk).not.toHaveProperty('memories')
})

it('shares durable mood across root Sessions while keeping their posture independent', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
  const { store, path } = await fixture()
  const first = SessionId('s1'), second = SessionId('s2')
  await store.attachSession(first)
  await store.attachSession(second)
  await store.setMood(first, { label: '专注', deltas: { energy: 0.4 }, reason: '当前任务表达姿态' })
  expect(store.snapshot(first).mood.label).toBe('专注')
  expect(store.snapshot(second).mood.label).toBe('专注')
  await store.setPosture(second, { label: '严肃', constraints: ['简洁'] })
  expect(store.snapshot(second).posture?.label).toBe('严肃')
  expect(store.snapshot(first).posture?.label).not.toBe('严肃')
  expect(store.snapshot(first).mood.simulated).toBe(true)
  await store.detachSession(first)
  expect(store.snapshot(first).mood.label).toBe('专注')
  expect(store.snapshot(first).posture).toBeUndefined()
  const reopened = await CompanionStore.open(path)
  await reopened.attachSession(first)
  expect(reopened.snapshot(first).mood.label).toBe('专注')
})

it('bounds editable growth independently of the base persona and allows disabling or removing it', async () => {
  const { store } = await fixture()
  const session = SessionId('s1')
  await store.attachSession(session)
  await store.setGrowthEnabled(true)
  for (let index = 0; index < 14; index++) await store.addGrowth({ text: `模拟成长 ${index}`, source: '用户允许的当前交互', weight: index + 1 })
  expect(store.persona().growth).toHaveLength(12)
  expect(store.snapshot(session).growth.length).toBeLessThanOrEqual(8)
  expect(store.snapshot(session).growthPolicy).toContain('低于基础人设')
  const entry = store.persona().growth[0]!
  await store.editGrowth(entry.id, { text: '用户更正后的模拟特征' })
  expect(store.persona().growth.find(item => item.id === entry.id)?.text).toBe('用户更正后的模拟特征')
  await store.removeGrowth(entry.id)
  expect(store.persona().growth.some(item => item.id === entry.id)).toBe(false)
  await store.setGrowthEnabled(false)
  expect(store.snapshot(session).growth).toEqual([])
})

it('rejects a snapshot over its complete UTF-8 domain budget without changing the old persona or mood', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
  const { store } = await fixture(1200)
  const session = SessionId('s1')
  await store.attachSession(session)
  const before = store.snapshot(session)
  await expect(store.updatePersona({ description: '汉'.repeat(600) })).rejects.toThrow(/byte|字节|上限/)
  expect(store.snapshot(session)).toEqual(before)
  await expect(store.setMood(session, { label: '汉'.repeat(1000), reason: '超长状态' })).rejects.toThrow(/byte|字节|上限/)
  expect(store.snapshot(session)).toEqual(before)
})

it('fails closed when a durable style violates the supported levels', async () => {
  const { path } = await fixture()
  const [rawBase] = readKvSnapshot(path, ['persona_base'])
  const document = JSON.parse(rawBase!) as { persona: { style: { sass: number } } }
  document.persona.style.sass = 99
  writeRawKv(path, 'persona_base', JSON.stringify(document))
  await expect(CompanionStore.open(path)).rejects.toThrow(/style|level|风格/)
})

it('keeps durable persona and mood unchanged when cancelled before mutation', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
  const { store } = await fixture()
  const session = SessionId('s1')
  await store.attachSession(session)
  const before = store.snapshot(session)
  const control = new AbortController()
  control.abort(new Error('operation cancelled'))
  const results = await Promise.allSettled([
    store.updatePersona({ name: '不应提交的名称' }, control.signal),
    store.setMood(session, { label: '不应提交的状态', reason: '已取消' }, control.signal),
  ])
  expect(results.every(result => result.status === 'rejected')).toBe(true)
  expect(store.snapshot(session)).toEqual(before)
})
