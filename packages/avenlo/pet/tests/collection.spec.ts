import type { PetState } from '../src/state.ts'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { PetAssets } from '../src/assets.ts'
import { resolveLimits } from '../src/config.ts'
import { closeAllPetCoreDbs, openPetCoreDb } from '../src/core-db-client.ts'
import { initialState } from '../src/state.ts'
import { PetStore } from '../src/store.ts'
import { readPetStatePayload, writePetStatePayload } from '../src/store-runtime-views.ts'
import type { PetId } from '../src/types.ts'

const roots: string[] = []
const openedStores: PetStore[] = []
const legacyId = brandString<PetId>('avenlo-pet')
const signal = () => new AbortController().signal
afterEach(async () => {
  vi.restoreAllMocks()
  for (const store of openedStores.splice(0)) await store.close()
  closeAllPetCoreDbs()
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-pet-collection-')) throw new Error('cleanup outside fixture')
    await rm(root, { recursive: true, force: true })
  }
})
async function openPet(path: string, config: Parameters<typeof PetStore.open>[1] = {}) {
  const store = await PetStore.open(path, config); openedStores.push(store); return store
}

function readDbPayload(path: string): string {
  const raw = readPetStatePayload(openPetCoreDb(path))
  if (raw === undefined) throw new Error('pet_state row missing')
  return raw
}

function seedDbPayload(path: string, payload: string, revision = 0): void {
  const db = openPetCoreDb(path)
  writePetStatePayload(db, revision, payload)
  db.close()
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-pet-collection-'))
  roots.push(root)
  const path = join(root, 'avenlo-core.sqlite')
  return { root, path }
}

async function seededFixture() {
  const entry = await fixture()
  const assets = new PetAssets(join(entry.root, 'assets'), resolveLimits({}))
  await assets.install(JSON.stringify({ id: 'fish', version: '1', actions: [
    { name: 'idle', file: 'idle.webm', role: 'idle' },
  ] }), [{ path: 'idle.webm', dataBase64: Buffer.from('synthetic-video').toString('base64') }], signal())
  const legacy = initialState()
  legacy.revision = 7
  legacy.enabled = true
  legacy.boundSessionId = SessionId('original-root')
  legacy.profile.name = '原大肥鱼'
  legacy.appearance = { id: 'fish', version: '1', revision: 3 }
  legacy.placement = { x: 8, y: -12, width: 320, height: 320 }
  legacy.growth = { enabled: true, currentStageId: 'young', stages: [
    { id: 'young', label: '幼年', appearanceId: 'fish', appearanceVersion: '1' },
  ] }
  legacy.processedGrowthEvents = [{ id: 'already-grown', targetStageId: 'young' }]
  seedDbPayload(entry.path, JSON.stringify({ format: 2, revision: 0, pets: { 'avenlo-pet': legacy } }), 0)
  return { ...entry, legacy }
}

it('creates a format2 collection inside avenlo-core.sqlite with the legacy identity', async () => {
  const { path } = await fixture()
  const store = await openPet(path)
  const disk: unknown = JSON.parse(readDbPayload(path)) as { revision: number; pets: Record<string, PetState> }
  expect(disk).toMatchObject({ format: 2, revision: 0, pets: { 'avenlo-pet': { format: 1, revision: 0 } } })
  expect(store.collectionView()).toMatchObject({ revision: 0, pets: [{ petId: legacyId, revision: 0 }] })
  store.dispose()
})

it('fails closed for a corrupt pet_state row without overwriting it', async () => {
  const { path } = await fixture()
  const corrupt = '{"format":2,"revision":'
  seedDbPayload(path, corrupt, 0)
  await expect(openPet(path)).rejects.toThrow()
  expect(readDbPayload(path)).toBe(corrupt)
})

it('adds an independent pet by cloning the template without copying assets or old growth events', async () => {
  const { root, path, legacy } = await seededFixture()
  const store = await openPet(path)
  const assetsBefore = await readdir(join(root, 'assets'))
  let notifications = 0
  const unsubscribe = store.subscribe(() => { notifications++ })
  const result = await store.addPet(legacyId, '小肥鱼', 0, signal())
  expect(result.petId).not.toBe(legacyId)
  expect(result.collection).toMatchObject({ revision: 1, pets: [
    { petId: legacyId, revision: 7, name: '原大肥鱼', enabled: true },
    { petId: result.petId, revision: 0, name: '小肥鱼', enabled: true, appearance: { id: 'fish', version: '1', revision: 3 }, placement: { x: 32, y: 12, width: 320, height: 320 }, growth: { enabled: true, currentStageId: 'young' } },
  ] })
  const disk = JSON.parse(readDbPayload(path)) as { revision: number; pets: Record<string, PetState> }
  expect(disk.pets['avenlo-pet']).toEqual(legacy)
  expect(disk.pets[result.petId]).toMatchObject({ format: 1, revision: 0, enabled: true, boundSessionId: 'original-root', profile: { name: '小肥鱼' }, appearance: legacy.appearance, growth: legacy.growth, processedGrowthEvents: [] })
  expect(disk.pets[result.petId]).not.toHaveProperty('command')
  expect(await readdir(join(root, 'assets'))).toEqual(assetsBefore)
  expect(notifications).toBe(1)
  unsubscribe(); store.dispose()
  const reopened = await openPet(path)
  expect(reopened.collectionView()).toEqual(result.collection)
  reopened.dispose()
})

it('does not enable a cloned pet when its template has no confirmed appearance', async () => {
  const { path } = await fixture()
  const store = await openPet(path)
  await store.configure({ enabled: true }, 0, signal())
  const result = await store.addPet(legacyId, '未选择形象', 0, signal())
  expect(result.collection.pets.find(pet => pet.petId === result.petId)).toMatchObject({ enabled: false, appearance: null })
  store.dispose()
})

it('keeps the collection revision independent of edits to the legacy pet', async () => {
  const { path } = await seededFixture()
  const store = await openPet(path)
  const added = await store.addPet(legacyId, '另一只', 0, signal())
  await store.configure({ profile: { name: '原宠改名' } }, 7, signal())
  const collection = store.collectionView()
  expect(collection).toMatchObject({ revision: 1, pets: [
    { petId: legacyId, revision: 8, name: '原宠改名' }, { petId: added.petId, revision: 0, name: '另一只' },
  ] })
  const disk: unknown = JSON.parse(readDbPayload(path))
  expect(disk).toHaveProperty(['pets', added.petId, 'profile', 'name'], '另一只')
  store.dispose()
})

it('serializes simultaneous collection additions with a collection revision check', async () => {
  const { path } = await seededFixture()
  const store = await openPet(path)
  const results = await Promise.allSettled([
    store.addPet(legacyId, '甲', 0, signal()),
    store.addPet(legacyId, '乙', 0, signal()),
  ])
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
  expect(store.collectionView()).toMatchObject({ revision: 1 })
  expect(store.collectionView().pets).toHaveLength(2)
  store.dispose()
})

it('rejects an oversized global pet summary before committing the collection', async () => {
  const { path } = await fixture()
  const store = await openPet(path, { maxSnapshotBytes: 1000 })
  let rejected = false
  for (let index = 0; index < 16; index++) {
    const beforePayload = readDbPayload(path), before = store.collectionView()
    const result = await store.addPet(legacyId, '萌'.repeat(20), before.revision, signal())
      .then(() => null, (error: unknown) => error)
    if (result === null) continue
    expect(result).toBeInstanceOf(Error)
    if (result instanceof Error) expect(result.message).toMatch(/collection.*(byte|budget)/i)
    expect(readDbPayload(path)).toBe(beforePayload)
    expect(store.collectionView()).toEqual(before)
    rejected = true
    break
  }
  expect(rejected).toBe(true)
  store.dispose()
  const reopened = await openPet(path, { maxSnapshotBytes: 1000 })
  expect(reopened.collectionView().pets.length).toBeGreaterThan(0)
  reopened.dispose()
})

it('rejects a per-pet edit that would overflow the published collection before writing', async () => {
  const { path } = await fixture()
  const ids = ['avenlo-pet', 'pet-1', 'pet-2', 'pet-3', 'pet-4']
  const pets: Record<string, ReturnType<typeof initialState>> = {}
  for (const id of ids) { const pet = initialState(); pet.profile.name = '初'; pets[id] = pet }
  const original = JSON.stringify({ format: 2, revision: 4, pets })
  seedDbPayload(path, original, 4)
  const entries = ids.map(id => ({ petId: id, revision: 0, name: '初', enabled: false, appearance: null,
    placement: { x: 100, y: 100, width: 462, height: 462 }, growth: { enabled: false, currentStageId: null } }))
  const before = { revision: 4, pets: entries }
  const after = structuredClone(before); after.pets[0]!.name = '华'.repeat(21)
  const size = (value: typeof before) => Buffer.byteLength(JSON.stringify({ domain: 'avenlo-pet', scope: { kind: 'global' }, value }))
  const budget = Math.floor((size(before) + size(after)) / 2)
  expect(budget).toBeGreaterThan(512); expect(budget).toBeLessThan(16_384)
  const store = await openPet(path, { maxSnapshotBytes: budget })
  await expect(store.configureFor(legacyId, { profile: { name: '华'.repeat(21) } }, 0, signal())).rejects.toThrow(/collection.*byte/i)
  expect(readDbPayload(path)).toBe(original)
  expect(store.view().profile.name).toBe('初')
  expect(store.collectionView().pets[0]?.name).toBe('初')
  store.dispose()
})

it('enforces the collection limit and keeps a shared asset after removing a pet', async () => {
  const { root, path } = await seededFixture()
  const store = await openPet(path, { maxPets: 2 })
  const originalAssets = await readdir(join(root, 'assets'))
  const added = await store.addPet(legacyId, '另一只', 0, signal())
  await expect(store.addPet(legacyId, '超限', 1, signal())).rejects.toThrow(/limit|上限/i)
  const removed = await store.removePet(legacyId, 1, signal())
  expect(removed).toMatchObject({ revision: 2, pets: [{ petId: added.petId }] })
  await expect(store.removePet(added.petId, 2, signal())).rejects.toThrow(/last|one|至少|唯一/i)
  expect(await readdir(join(root, 'assets'))).toEqual(originalAssets)
  store.dispose()
  const reopened = await openPet(path)
  expect(() => reopened.view()).toThrow(/unknown|removed/i)
  expect(reopened.viewFor(added.petId).appearance?.id).toBe('fish')
  reopened.dispose()
})

it.each(['__proto__', 'constructor', 'prototype', '../escape'])('refuses an unsafe pet ID %s in format2 without changing the db', async (id) => {
  const { path } = await fixture()
  const pets: Record<string, unknown> = JSON.parse(`{${JSON.stringify(id)}:${JSON.stringify(initialState())}}`) as Record<string, unknown>
  const raw = JSON.stringify({ format: 2, revision: 0, pets })
  seedDbPayload(path, raw, 0)
  await expect(openPet(path)).rejects.toThrow()
  expect(readDbPayload(path)).toBe(raw)
})
