import type { PetState } from '../src/state.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { closeAllPetCoreDbs, openPetCoreDb } from '../src/core-db-client.ts'
import { PetStore } from '../src/store.ts'
import { readPetStatePayload, writePetStatePayload } from '../src/store-runtime-views.ts'
import type { PetId, PetView } from '../src/types.ts'

const roots: string[] = [], stores: PetStore[] = []
const legacy = brandString<PetId>('avenlo-pet')
const signal = () => new AbortController().signal
const task = '学'.repeat(40)
afterEach(async () => {
  vi.restoreAllMocks(); vi.useRealTimers()
  for (const store of stores.splice(0)) await store.close()
  closeAllPetCoreDbs()
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-work-budget-')) throw new Error('cleanup outside fixture')
    await rm(root, { recursive: true, force: true })
  }
})

function budgetSize(view: PetView): number {
  const value = { ...view, renderer: { generation: Number.MAX_SAFE_INTEGER, ready: false } }
  return Buffer.byteLength(JSON.stringify({ domain: 'avenlo-pet', scope: { kind: 'global' }, value }))
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-work-budget-')); roots.push(root)
  const path = join(root, 'avenlo-core.sqlite')
  const probe = await PetStore.open(path); stores.push(probe)
  const initial = probe.view()
  await probe.close()
  return { path, initial }
}
async function openBudget(path: string, budget: number): Promise<PetStore> {
  expect(budget).toBeGreaterThanOrEqual(512)
  expect(budget).toBeLessThanOrEqual(16_384)
  const store = await PetStore.open(path, { maxSnapshotBytes: budget }); stores.push(store); return store
}

function expectTruthfulBoundedWork(store: PetStore, budget: number, state: 'working' | 'thinking' = 'working'): void {
  let view: PetView | undefined, error: unknown
  try { view = store.view() } catch (caught) { error = caught }
  if (view === undefined) { expect(String(error)).toMatch(/budget|byte|工作|预算/i); return }
  expect(view.work.state).toBe(state)
  if (view.work.task !== task) {
    expect(view.work.task).toBeTypeOf('string')
    expect(view.work.task!.endsWith('…')).toBe(true)
    expect(task.startsWith(view.work.task!.slice(0, -1))).toBe(true)
  }
  expect(budgetSize(view)).toBeLessThanOrEqual(budget)
}

it.each(['setWork', 'setWorkTask'] as const)('retains and notifies the real work state when %s details exceed the view budget', async (kind) => {
  const { path, initial } = await fixture()
  const short = { ...initial, work: { state: 'working' as const, task: null } }
  const detailed = { ...initial, work: { state: 'working' as const, task } }
  const budget = Math.floor((budgetSize(short) + budgetSize(detailed)) / 2)
  const store = await openBudget(path, budget)
  if (kind === 'setWorkTask') store.setWork('work-root', 'working')
  let notifications = 0
  const off = store.subscribePet(legacy, () => { notifications++ })
  let error: unknown
  try {
    if (kind === 'setWork') store.setWork('work-root', 'working', task)
    else store.setWorkTask('work-root', task)
  } catch (caught) { error = caught }
  if (error !== undefined) {
    expect(error).toBeInstanceOf(Error)
    if (error instanceof Error) expect(error.message).toMatch(/budget|byte|工作|预算/i)
  }
  expect(notifications).toBeGreaterThan(0)
  expectTruthfulBoundedWork(store, budget)
  off()
})

it('makes an extreme legacy view explicitly unavailable and recovers when the real work state clears', async () => {
  const { path, initial } = await fixture()
  const budget = budgetSize(initial)
  const store = await openBudget(path, budget)
  let notifications = 0
  const off = store.subscribePet(legacy, () => { notifications++ })
  expect(() =>{  store.setWork('work-root', 'thinking') }).not.toThrow()
  expect(() => store.view()).toThrow(/work view byte limit/)
  expect(notifications).toBe(1)
  store.setWork('work-root', null)
  expect(store.view().work).toMatchObject({ state: 'idle', task: null })
  expect(notifications).toBe(2)
  off()
})

it('notifies another pet even if an unavailable legacy work view makes its observer throw', async () => {
  const { path, initial } = await fixture()
  const db = openPetCoreDb(path)
  const disk = JSON.parse(readPetStatePayload(db) ?? '{}') as { revision: number; pets: Record<string, PetState> }
  const original = disk.pets[legacy]
  if (original === undefined) throw new Error('Fixture is missing the original pet')
  const other = structuredClone(original)
  other.profile.name = 'B'; other.profile.workEnabled = false
  disk.pets['pet-b'] = other; disk.revision = 1
  writePetStatePayload(db, 1, JSON.stringify(disk))
  db.close()
  const store = await openBudget(path, budgetSize(initial))
  const second = brandString<PetId>('pet-b')
  let otherNotifications = 0
  const offA = store.subscribePet(legacy, () => { store.viewFor(legacy) })
  const offB = store.subscribePet(second, () => { otherNotifications++ })
  store.setWork('work-root', 'thinking')
  expect(otherNotifications).toBe(1)
  expect(store.viewFor(second).work).toMatchObject({ state: 'idle' })
  expect(() => store.viewFor(legacy)).toThrow(/work view byte limit/)
  store.setWork('work-root', null)
  expect(otherNotifications).toBe(2)
  expect(store.viewFor(legacy).work).toMatchObject({ state: 'idle' })
  offA(); offB()
})

it('never reports a committed profile write as failed when real work changes during the atomic writer', async () => {
  const { path, initial } = await fixture()
  const name = '肥'.repeat(21)
  const renamed = { ...initial, profile: { ...initial.profile, name } }
  const working = { ...initial, work: { state: 'thinking' as const, task } }
  const both = { ...renamed, work: working.work }
  const budget = Math.max(budgetSize(renamed), budgetSize(working)) + 1
  expect(budget).toBeLessThan(budgetSize(both))
  const store = await openBudget(path, budget)
  const before = readPetStatePayload(openPetCoreDb(path))
  let entered!: () => void, resume!: () => void
  const enteredGate = new Promise<void>((resolve) => { entered = resolve })
  const resumeGate = new Promise<void>((resolve) => { resume = resolve })
  const rawPersist: unknown = Reflect.get(store, 'persistCollection')
  if (typeof rawPersist !== 'function') throw new Error('missing persistCollection')
  Reflect.set(store, 'persistCollection', async (...args: unknown[]): Promise<void> => {
    entered()
    await resumeGate
    await Promise.resolve(Reflect.apply(rawPersist, store, args))
  })
  const update = store.configure({ profile: { name } }, initial.revision, signal())
    .then(value => ({ value }), (error: unknown) => ({ error }))
  try {
    const first = await Promise.race([enteredGate.then(() => 'writer' as const), update.then(() => 'settled' as const)])
    if (first === 'settled') {
      const outcome = await update
      if (!('error' in outcome)) throw new Error('Expected a rejected update before the atomic writer entered')
      expect(outcome.error).toBeInstanceOf(Error)
      expect(readPetStatePayload(openPetCoreDb(path))).toBe(before)
      store.setWork('work-root', 'thinking', task)
      expectTruthfulBoundedWork(store, budget, 'thinking')
      return
    }
    store.setWork('work-root', 'thinking', task)
    resume()
    expect(await update).toMatchObject({ value: { profile: { name } } })
    const disk: unknown = JSON.parse(readPetStatePayload(openPetCoreDb(path)) ?? '{}')
    expect(disk).toHaveProperty(['pets', legacy, 'profile', 'name'], name)
    expectTruthfulBoundedWork(store, budget, 'thinking')
  } finally { Reflect.set(store, 'persistCollection', rawPersist); resume(); await update }
})
