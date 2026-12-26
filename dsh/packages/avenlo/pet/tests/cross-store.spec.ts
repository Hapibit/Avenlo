import type { PetState } from '../src/state.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { closeAllPetCoreDbs, openPetCoreDb, runSerializedForPetDb } from '../src/core-db-client.ts'
import { PetStore } from '../src/store.ts'
import { readPetStatePayload, writePetStatePayload } from '../src/store-runtime-views.ts'
import type { PetCommandId, PetId } from '../src/types.ts'

const roots: string[] = [], stores: PetStore[] = []
const legacy = brandString<PetId>('avenlo-pet')
const signal = () => new AbortController().signal
const manifest = (id: string) => JSON.stringify({ id, version: '1', actions: [
  { name: 'idle', file: 'idle.webm', role: 'idle' }, { name: 'wave', file: 'wave.webm', role: 'action' },
] })
const files = () => ['idle.webm', 'wave.webm'].map(path => ({ path, dataBase64: Buffer.from(`synthetic-${path}`).toString('base64') }))
afterEach(async () => {
  vi.restoreAllMocks()
  for (const store of stores.splice(0)) await store.close()
  closeAllPetCoreDbs()
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-cross-store-')) throw new Error('cleanup outside fixture')
    await rm(root, { recursive: true, force: true })
  }
})

function readDbPayload(path: string): string {
  const raw = readPetStatePayload(openPetCoreDb(path))
  if (raw === undefined) throw new Error('pet_state missing')
  return raw
}

async function fixture(appearance = false) {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-cross-store-')); roots.push(root)
  const path = join(root, 'avenlo-core.sqlite')
  const first = await PetStore.open(path); stores.push(first)
  if (appearance) {
    const candidate = await first.importAppearance(manifest('fish'), files(), first.view().revision, signal())
    await first.confirmAppearance(candidate.pendingAppearance!.requestId, true, '', signal())
    await first.configure({ enabled: true }, first.view().revision, signal())
  }
  return { root, path, first }
}

it('reclaims an unreferenced custom package only after another store releases its pending projection', async () => {
  const { path, first } = await fixture(true)
  const second = await PetStore.open(path); stores.push(second)
  const offered = await first.importAppearance(manifest('pending-gc'), files(), first.view().revision, signal())
  const candidate = offered.pendingAppearance
  if (!candidate) throw new Error('missing pending candidate')
  expect(await second.listCustomAppearances(signal())).toContainEqual(expect.objectContaining({ id: 'pending-gc', used: true }))
  await expect(second.removeCustomAppearance('pending-gc', '1', signal())).rejects.toThrow(/in use/u)
  await expect(second.removeCustomAppearance('fish', '1', signal())).rejects.toThrow(/in use/u)
  await first.confirmAppearance(candidate.requestId, false, 'synthetic rejection', signal())
  const staged = await second.configure({ growth: { stages: [
    { id: 'stage-2', label: '将来形态', appearanceId: 'pending-gc', appearanceVersion: '1' },
  ] } }, second.view().revision, signal())
  await expect(first.removeCustomAppearance('pending-gc', '1', signal())).rejects.toThrow(/in use/u)
  await second.configure({ growth: { stages: [] } }, staged.revision, signal())
  await first.removeCustomAppearance('pending-gc', '1', signal())
  expect(await second.listCustomAppearances(signal())).toEqual([expect.objectContaining({ id: 'fish', used: true })])
  const imported = await second.importAppearance(manifest('pending-gc'), files(), second.view().revision, signal())
  expect(imported.pendingAppearance?.id).toBe('pending-gc')
})

it('reconciles another store’s added pet before committing an unrelated edit', async () => {
  const { path, first } = await fixture()
  const second = await PetStore.open(path); stores.push(second)
  const added = await first.addPet(legacy, '外部新增', 0, signal())
  await second.configure({ profile: { name: '旧宠已改' } }, 0, signal())
  expect(second.collectionView().pets.map(pet => pet.petId)).toContain(added.petId)
  expect(second.viewFor(added.petId)).toMatchObject({ profile: { name: '外部新增' }, revision: 0 })
  const disk: unknown = JSON.parse(readDbPayload(path))
  expect(disk).toHaveProperty(['pets', legacy, 'profile', 'name'], '旧宠已改')
  expect(disk).toHaveProperty(['pets', added.petId, 'profile', 'name'], '外部新增')
})

it('retires a pet removed by another store before accepting a later local command', async () => {
  const { path, first } = await fixture(true)
  const added = await first.addPet(legacy, '外部删除', 0, signal())
  const second = await PetStore.open(path); stores.push(second)
  const prior = second.viewFor(added.petId)
  second.rendererReadyFor(added.petId, null, prior.renderer.generation)
  await first.removePet(added.petId, 1, signal())
  await second.configure({ profile: { name: '仍然存在' } }, second.view().revision, signal())
  expect(second.collectionView().pets.map(pet => pet.petId)).not.toContain(added.petId)
  expect(() => second.viewFor(added.petId)).toThrow(/unknown|removed|不存在/i)
  expect(() => second.playFor(added.petId, SessionId('cross-root'), 'wave', prior.appearance!.revision,
    brandString<PetCommandId>('deleted-pet-command'))).toThrow(/unknown|removed|不存在/i)
})

it('revokes a stale candidate and refreshes the pet when another store commits a newer revision', async () => {
  const { path, first } = await fixture(true)
  const second = await PetStore.open(path); stores.push(second)
  const original = first.view()
  const candidate = await second.importAppearance(manifest('candidate'), files(), second.view().revision, signal())
  await first.configure({ profile: { name: '另一进程的新名字' } }, original.revision, signal())
  const beforePayload = readDbPayload(path)
  await expect(second.confirmAppearance(candidate.pendingAppearance!.requestId, true, '', signal())).rejects.toThrow(/revision|revoked|pending|conflict/i)
  expect(readDbPayload(path)).toBe(beforePayload)
  expect(second.view()).toMatchObject({ revision: original.revision + 1, profile: { name: '另一进程的新名字' }, appearance: { id: 'fish' }, pendingAppearance: null })
})

it('notifies another open store of external add and removal without requiring a local write', async () => {
  const { path, first } = await fixture()
  const second = await PetStore.open(path); stores.push(second)
  let changes = 0
  const off = second.subscribe(() => { changes++ })
  const added = await first.addPet(legacy, '跨实例可见', 0, signal())
  await vi.waitFor(() => {
    expect(second.collectionView().pets.map(pet => pet.petId)).toContain(added.petId)
    expect(second.viewFor(added.petId).profile.name).toBe('跨实例可见')
  }, { timeout: 3000, interval: 20 })
  await first.removePet(added.petId, 1, signal())
  await vi.waitFor(() => {
    expect(second.collectionView().pets.map(pet => pet.petId)).not.toContain(added.petId)
    expect(() => second.viewFor(added.petId)).toThrow(/unknown|removed|不存在/i)
  }, { timeout: 3000, interval: 20 })
  expect(changes).toBeGreaterThanOrEqual(2)
  off()
})

it('rejects a new action on an externally deleted pet before a stale runtime can be used', async () => {
  const { path, first } = await fixture(true)
  const added = await first.addPet(legacy, '即将删除', 0, signal())
  const second = await PetStore.open(path); stores.push(second)
  const prior = second.viewFor(added.petId)
  second.rendererReadyFor(added.petId, null, prior.renderer.generation)
  await first.removePet(added.petId, 1, signal())
  expect(() => second.playFor(added.petId, SessionId('cross-root'), 'wave', prior.appearance!.revision,
    brandString<PetCommandId>('must-not-play'))).toThrow(/unknown|removed|stale|refresh|同步|不存在/i)
})

it('preserves an unchanged pet candidate when another store only adds a different pet', async () => {
  const { path, first } = await fixture(true)
  const second = await PetStore.open(path); stores.push(second)
  const pending = await second.importAppearance(manifest('candidate'), files(), second.view().revision, signal())
  const added = await first.addPet(legacy, '不影响候选', 0, signal())
  await vi.waitFor(() => {
    expect(second.collectionView().pets.map(pet => pet.petId)).toContain(added.petId)
  }, { timeout: 3000, interval: 20 })
  expect(second.view().pendingAppearance?.requestId).toBe(pending.pendingAppearance!.requestId)
})

it('cancels a blocked refresh before waiting on another serialized writer when closing', async () => {
  const { path, first } = await fixture()
  let entered!: () => void, release!: () => void
  const enteredGate = new Promise<void>((resolve) => { entered = resolve })
  const releaseGate = new Promise<void>((resolve) => { release = resolve })
  const holder = runSerializedForPetDb(path, undefined, async () => { entered(); await releaseGate }, 'pet-state')
  await enteredGate
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const db = openPetCoreDb(path)
    const disk = JSON.parse(readDbPayload(path)) as { revision: number; pets: Record<string, PetState> }
    const originalPet = disk.pets[legacy]
    if (originalPet === undefined) throw new Error('Fixture is missing the original pet')
    originalPet.revision++
    originalPet.profile.name = '另一写入者'
    writePetStatePayload(db, disk.revision, JSON.stringify(disk))
    expect(() => first.collectionView()).toThrow(/stale|refresh|同步/i)
    const timeout = new Promise<string>((resolve) => { timer = setTimeout(() => { resolve('timeout') }, 1000) })
    const result = await Promise.race([first.close().then(() => 'closed'), timeout])
    expect(result).toBe('closed')
    await first.close()
    expect(() => first.view()).toThrow(/disposed|closed|closing/i)
  } finally { if (timer !== undefined) clearTimeout(timer); release(); await holder }
})

it('waits for an already-started writer before close completes', async () => {
  const { path, first } = await fixture()
  let entered!: () => void, resume!: () => void
  const enteredGate = new Promise<void>((resolve) => { entered = resolve })
  const resumeGate = new Promise<void>((resolve) => { resume = resolve })
  const rawPersist: unknown = Reflect.get(first, 'persistCollection')
  if (typeof rawPersist !== 'function') throw new Error('missing persistCollection')
  Reflect.set(first, 'persistCollection', async (...args: unknown[]): Promise<void> => {
    entered()
    await resumeGate
    await Promise.resolve(Reflect.apply(rawPersist, first, args))
  })
  const update = first.configure({ profile: { name: '已开始写入' } }, 0, signal())
  await enteredGate
  try {
    let closed = false
    const closing = first.close().then(() => { closed = true })
    await Promise.resolve()
    expect(closed).toBe(false)
    resume()
    await update; await closing
    const disk: unknown = JSON.parse(readDbPayload(path))
    expect(disk).toHaveProperty(['pets', legacy, 'profile', 'name'], '已开始写入')
    expect(() => first.view()).toThrow(/disposed|closed|closing/i)
  } finally { Reflect.set(first, 'persistCollection', rawPersist); resume(); await update.catch(() => {}) }
})

it('does not retry a persistently corrupt external row in an observer notification loop', async () => {
  const { path, first } = await fixture()
  let notifications = 0
  const off = first.subscribe(() => {
    notifications++
    try {
      first.collectionView()
    } catch (_corruptSnapshot) {
      // Corrupt external row throws during observer check; test asserts bounded notifications and explicit throw.
    }
  })
  try {
    const db = openPetCoreDb(path)
    writePetStatePayload(db, 1, '{broken')
    db.notifyDomainChanged('pet', { revision: 1 })
    await vi.waitFor(() => { expect(notifications).toBeGreaterThan(0) }, { timeout: 3000, interval: 20 })
    const before = notifications
    await new Promise<void>((resolve) => { setTimeout(resolve, 150) })
    expect(notifications - before).toBeLessThan(10)
    expect(() => first.collectionView()).toThrow(/external|invalid|sync|同步/i)
    expect(readDbPayload(path)).toBe('{broken')
  } finally { off(); first.dispose(); await first.idle() }
})
