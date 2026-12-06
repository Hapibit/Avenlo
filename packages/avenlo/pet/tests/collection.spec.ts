import type { PetState } from '../src/state.ts'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import * as atomicWrite from '@deepseek-ai/dsh-atomic-write'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { PetAssets } from '../src/assets.ts'
import { resolveLimits } from '../src/config.ts'
import { initialState } from '../src/state.ts'
import { PetStore } from '../src/store.ts'
import type { PetId } from '../src/types.ts'

const roots: string[] = []
const openedStores: PetStore[] = []
const legacyId = brandString<PetId>('avenlo-pet')
const signal = () => new AbortController().signal
afterEach(async () => {
  vi.restoreAllMocks()
  for (const store of openedStores.splice(0)) await store.close()
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-pet-collection-')) throw new Error('cleanup outside fixture')
    await rm(root, { recursive: true, force: true })
  }
})
async function openPet(path: string, config: Parameters<typeof PetStore.open>[1] = {}) {
  const store = await PetStore.open(path, config); openedStores.push(store); return store
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-pet-collection-'))
  roots.push(root)
  const path = join(root, 'pet.json')
  return { root, path, backup: `${path}.format1.bak` }
}

async function legacyFixture() {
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
  const bytes = Buffer.from(`${JSON.stringify(legacy, null, 2)}\n `, 'utf8')
  await writeFile(entry.path, bytes)
  return { ...entry, legacy, bytes }
}

it('creates a format2 collection with the legacy identity and no unnecessary backup', async () => {
  const { path, backup } = await fixture()
  const store = await openPet(path)
  const disk: unknown = JSON.parse(await readFile(path, 'utf8')) as { revision: number; pets: Record<string, PetState> }
  expect(disk).toMatchObject({ format: 2, revision: 0, pets: { 'avenlo-pet': { format: 1, revision: 0 } } })
  expect(store.collectionView()).toMatchObject({ revision: 0, pets: [{ petId: legacyId, revision: 0 }] })
  await expect(readFile(backup)).rejects.toMatchObject({ code: 'ENOENT' })
  store.dispose()
})

it('backs up exact format1 bytes before migrating all known legacy pet state', async () => {
  const { path, backup, legacy, bytes } = await legacyFixture()
  const store = await openPet(path)
  expect(await readFile(backup)).toEqual(bytes)
  const disk: unknown = JSON.parse(await readFile(path, 'utf8')) as { revision: number; pets: Record<string, PetState> }
  expect(disk).toEqual({ format: 2, revision: 0, pets: { 'avenlo-pet': legacy } })
  expect(store.view()).toMatchObject({ revision: 7, enabled: true, boundSessionId: 'original-root', profile: { name: '原大肥鱼' }, appearance: { id: 'fish', revision: 3 }, growth: { enabled: true, currentStageId: 'young' }, placement: legacy.placement })
  store.dispose()
  const reopened = await openPet(path)
  expect(reopened.view()).toMatchObject({ revision: 7, appearance: { id: 'fish' }, growth: { currentStageId: 'young' } })
  expect(await readFile(backup)).toEqual(bytes)
  reopened.dispose()
})

it('fails closed for a corrupt legacy file without writing a backup', async () => {
  const { path, backup } = await fixture()
  const corrupt = Buffer.from('{"format":1,"revision":', 'utf8')
  await writeFile(path, corrupt)
  await expect(openPet(path)).rejects.toThrow()
  expect(await readFile(path)).toEqual(corrupt)
  await expect(readFile(backup)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('refuses a conflicting backup without changing either file', async () => {
  const { path, backup, bytes } = await legacyFixture()
  const existing = Buffer.from('earlier backup; preserve exactly', 'utf8')
  await writeFile(backup, existing)
  await expect(openPet(path)).rejects.toThrow(/backup|备份/i)
  expect(await readFile(path)).toEqual(bytes)
  expect(await readFile(backup)).toEqual(existing)
})

it('reuses an identical backup after an atomic migration write fails', async () => {
  const { path, backup, legacy, bytes } = await legacyFixture()
  const write = vi.spyOn(atomicWrite, 'writeFileAtomic').mockRejectedValueOnce(new Error('synthetic migration failure'))
  await expect(openPet(path)).rejects.toThrow('synthetic migration failure')
  expect(await readFile(path)).toEqual(bytes)
  expect(await readFile(backup)).toEqual(bytes)
  write.mockRestore()
  const store = await openPet(path)
  expect(await readFile(backup)).toEqual(bytes)
  expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ format: 2, revision: 0, pets: { 'avenlo-pet': legacy } })
  store.dispose()
})

it('adds an independent pet by cloning the template without copying assets or old growth events', async () => {
  const { root, path, legacy } = await legacyFixture()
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
  const disk = JSON.parse(await readFile(path, 'utf8')) as { revision: number; pets: Record<string, PetState> }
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
  const { path } = await legacyFixture()
  const store = await openPet(path)
  const added = await store.addPet(legacyId, '另一只', 0, signal())
  await store.configure({ profile: { name: '原宠改名' } }, 7, signal())
  const collection = store.collectionView()
  expect(collection).toMatchObject({ revision: 1, pets: [
    { petId: legacyId, revision: 8, name: '原宠改名' }, { petId: added.petId, revision: 0, name: '另一只' },
  ] })
  const disk: unknown = JSON.parse(await readFile(path, 'utf8'))
  expect(disk).toHaveProperty(['pets', added.petId, 'profile', 'name'], '另一只')
  store.dispose()
})

it('serializes simultaneous collection additions with a collection revision check', async () => {
  const { path } = await legacyFixture()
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
    const beforeBytes = await readFile(path), before = store.collectionView()
    const result = await store.addPet(legacyId, '萌'.repeat(20), before.revision, signal())
      .then(() => null, (error: unknown) => error)
    if (result === null) continue
    expect(result).toBeInstanceOf(Error)
    if (result instanceof Error) expect(result.message).toMatch(/collection.*(byte|budget)/i)
    expect(await readFile(path)).toEqual(beforeBytes)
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
  const original = Buffer.from(JSON.stringify({ format: 2, revision: 4, pets }), 'utf8')
  await writeFile(path, original)
  const entries = ids.map(id => ({ petId: id, revision: 0, name: '初', enabled: false, appearance: null,
    placement: { x: 100, y: 100, width: 462, height: 462 }, growth: { enabled: false, currentStageId: null } }))
  const before = { revision: 4, pets: entries }
  const after = structuredClone(before); after.pets[0]!.name = '华'.repeat(21)
  const size = (value: typeof before) => Buffer.byteLength(JSON.stringify({ domain: 'avenlo-pet', scope: { kind: 'global' }, value }))
  const budget = Math.floor((size(before) + size(after)) / 2)
  expect(budget).toBeGreaterThan(512); expect(budget).toBeLessThan(16_384)
  const store = await openPet(path, { maxSnapshotBytes: budget })
  await expect(store.configureFor(legacyId, { profile: { name: '华'.repeat(21) } }, 0, signal())).rejects.toThrow(/collection.*byte/i)
  expect(await readFile(path)).toEqual(original)
  expect(store.view().profile.name).toBe('初')
  expect(store.collectionView().pets[0]?.name).toBe('初')
  store.dispose()
})

it('enforces the collection limit and keeps a shared asset after removing a pet', async () => {
  const { root, path } = await legacyFixture()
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

it.each(['__proto__', 'constructor', 'prototype', '../escape'])('refuses an unsafe pet ID %s in format2 without changing the file', async (id) => {
  const { path } = await fixture()
  const pets: Record<string, unknown> = JSON.parse(`{${JSON.stringify(id)}:${JSON.stringify(initialState())}}`) as Record<string, unknown>
  const bytes = Buffer.from(JSON.stringify({ format: 2, revision: 0, pets }), 'utf8')
  await writeFile(path, bytes)
  await expect(openPet(path)).rejects.toThrow()
  expect(await readFile(path)).toEqual(bytes)
})
