import type { PetState } from '../src/state.ts'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { PetAssets } from '../src/assets.ts'
import { closeAllPetCoreDbs, openPetCoreDb } from '../src/core-db-client.ts'
import { PetStore } from '../src/store.ts'
import { readPetStatePayload } from '../src/store-runtime-views.ts'
import type { PetCommandId, PetId } from '../src/types.ts'

const roots: string[] = []
const openedStores: PetStore[] = []
const legacy = brandString<PetId>('avenlo-pet')
const session = SessionId('shared-root')
const signal = () => new AbortController().signal
const manifest = (id: string) => JSON.stringify({ id, version: '1', actions: [
  { name: 'idle', file: 'idle.webm', role: 'idle' }, { name: 'wave', file: 'wave.webm', role: 'action' },
] })
const files = () => ['idle.webm', 'wave.webm'].map(path => ({ path, dataBase64: Buffer.from(`synthetic-${path}`).toString('base64') }))
afterEach(async () => {
  vi.restoreAllMocks()
  for (const store of openedStores.splice(0)) await store.close()
  closeAllPetCoreDbs()
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-multipet-runtime-')) throw new Error('cleanup outside fixture')
    await rm(root, { recursive: true, force: true })
  }
})
function readDbJson(path: string): unknown {
  return JSON.parse(readPetStatePayload(openPetCoreDb(path)) ?? '{}')
}
async function openPet(path: string): Promise<PetStore> { const store = await PetStore.open(path); openedStores.push(store); return store }

async function fixture(appearance = true) {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-multipet-runtime-'))
  roots.push(root)
  const path = join(root, 'avenlo-core.sqlite'), store = await openPet(path)
  if (appearance) {
    const pending = await store.importAppearance(manifest('fish'), files(), store.view().revision, signal())
    await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal())
    await store.configure({ enabled: true }, store.view().revision, signal())
  }
  const added = await store.addPet(legacy, '第二只', store.collectionView().revision, signal())
  return { root, path, store, second: added.petId }
}

it('persists simultaneous per-pet edits at the same revision without overwriting the other pet', async () => {
  const { path, store, second } = await fixture(false)
  expect(store.viewFor(legacy).revision).toBe(0)
  expect(store.viewFor(second).revision).toBe(0)
  await Promise.all([
    store.configureFor(legacy, { profile: { name: '第一只' }, placement: { x: 11, y: 12, width: 200, height: 200 } }, 0, signal()),
    store.configureFor(second, { profile: { name: '第二只新名' }, placement: { x: 31, y: 32, width: 220, height: 220 } }, 0, signal()),
  ])
  expect(store.view()).toEqual(store.viewFor(legacy))
  expect(store.viewFor(legacy)).toMatchObject({ revision: 1, profile: { name: '第一只' }, placement: { x: 11, y: 12 } })
  expect(store.viewFor(second)).toMatchObject({ revision: 1, profile: { name: '第二只新名' }, placement: { x: 31, y: 32 } })
  expect(store.collectionView().revision).toBe(1)
  const disk: unknown = readDbJson(path)
  expect(disk).toHaveProperty(['pets', legacy, 'profile', 'name'], '第一只')
  expect(disk).toHaveProperty(['pets', second, 'profile', 'name'], '第二只新名')
  store.dispose()
  const reopened = await openPet(path)
  expect(reopened.viewFor(legacy).placement).toMatchObject({ x: 11, y: 12 })
  expect(reopened.viewFor(second).placement).toMatchObject({ x: 31, y: 32 })
  reopened.dispose()
})

it('keeps simultaneous candidate preparations and asset permissions per pet', async () => {
  const { path, store, second } = await fixture()
  const [a, b] = await Promise.all([
    store.importAppearanceFor(legacy, manifest('shape-a'), files(), store.viewFor(legacy).revision, signal()),
    store.importAppearanceFor(second, manifest('shape-b'), files(), store.viewFor(second).revision, signal()),
  ])
  expect(a.pendingAppearance?.id).toBe('shape-a')
  expect(b.pendingAppearance?.id).toBe('shape-b')
  expect(a.pendingAppearance?.requestId).not.toBe(b.pendingAppearance?.requestId)
  await expect(store.assetFor(second, 'shape-a', '1', 'idle', signal())).rejects.toThrow(/current|pending/)
  expect(() => store.catalogFor(second, 'shape-a', '1')).toThrow(/current|pending/)
  await expect(store.confirmAppearanceFor(legacy, b.pendingAppearance!.requestId, true, '', signal())).rejects.toThrow(/pending|request/)
  expect(store.viewFor(second).pendingAppearance?.requestId).toBe(b.pendingAppearance!.requestId)
  const aCommitted = await store.confirmAppearanceFor(legacy, a.pendingAppearance!.requestId, true, '', signal())
  const bFailed = await store.confirmAppearanceFor(second, b.pendingAppearance!.requestId, false, 'decode failed', signal())
  expect(aCommitted).toMatchObject({ appearance: { id: 'shape-a' }, pendingAppearance: null })
  expect(bFailed).toMatchObject({ appearance: { id: 'fish' }, pendingAppearance: null })
  store.dispose()
  const reopened = await openPet(path)
  expect(reopened.viewFor(legacy).appearance?.id).toBe('shape-a')
  expect(reopened.viewFor(second).appearance?.id).toBe('fish')
  reopened.dispose()
})

it('isolates same-session command IDs, same-generation receipts and cancellation by pet', async () => {
  const { store, second } = await fixture()
  const a = store.viewFor(legacy)
  let b = store.viewFor(second)
  for (let attempt = 0; attempt < 5 && b.renderer.generation < a.renderer.generation; attempt++) {
    b = store.rendererDetachedFor(second, b.renderer.generation)
  }
  expect(b.renderer.generation).toBe(a.renderer.generation)
  store.rendererReadyFor(legacy, null, a.renderer.generation)
  store.rendererReadyFor(second, null, b.renderer.generation)
  const commandId = brandString<PetCommandId>('same-command')
  const commandA = store.playFor(legacy, session, 'wave', a.appearance!.revision, commandId)
  const commandB = store.playFor(second, session, 'wave', b.appearance!.revision, commandId)
  expect(commandA.petId).toBe(legacy); expect(commandB.petId).toBe(second)
  expect(store.reportFor(legacy, { ...commandB, status: 'playing' })).toBe('identity-mismatch')
  expect(store.viewFor(legacy).command?.status).toBe('accepted')
  expect(store.viewFor(second).command?.status).toBe('accepted')
  const abortA = new AbortController()
  const waitA = store.waitForCommand(commandA, abortA.signal), waitB = store.waitForCommand(commandB, signal())
  abortA.abort(new Error('cancel first pet'))
  expect(store.viewFor(legacy).command?.cancelRequestedAt).toBeTypeOf('number')
  expect(store.viewFor(second).command?.cancelRequestedAt).toBeUndefined()
  expect(store.reportFor(legacy, { ...commandA, status: 'cancelled' })).toBe('ok')
  expect(store.reportFor(second, { ...commandB, status: 'ended' })).toBe('ok')
  expect(await waitA).toMatchObject({ petId: legacy, status: 'cancelled', rendererTerminalReported: true })
  expect(await waitB).toMatchObject({ petId: second, status: 'ended', rendererTerminalReported: true })
  store.rendererDetachedFor(legacy, a.renderer.generation)
  expect(store.viewFor(second).renderer).toMatchObject({ generation: b.renderer.generation, ready: true })
  store.dispose()
})

it('notifies only the changed pet while preserving the legacy view', async () => {
  const { store, second } = await fixture(false)
  let firstNotices = 0, secondNotices = 0
  const offA = store.subscribePet(legacy, () => { firstNotices++ })
  const offB = store.subscribePet(second, () => { secondNotices++ })
  await store.configureFor(legacy, { profile: { name: '第一只' } }, 0, signal())
  expect(firstNotices).toBe(1); expect(secondNotices).toBe(0)
  await store.configureFor(second, { profile: { name: '第二只' } }, 0, signal())
  expect(firstNotices).toBe(1); expect(secondNotices).toBe(1)
  expect(store.view()).toEqual(store.viewFor(legacy))
  offA(); offB(); store.dispose()
})

it('uses the same growth event independently for each pet and cancels only the selected candidate', async () => {
  const { path, store, second } = await fixture()
  const imported = await store.importAppearanceFor(legacy, manifest('grown'), files(), store.viewFor(legacy).revision, signal())
  await store.confirmAppearanceFor(legacy, imported.pendingAppearance!.requestId, true, '', signal())
  const growth = { enabled: true, stages: [{ id: 'grown-stage', label: '成长', appearanceId: 'grown', appearanceVersion: '1' }] }
  const restore = await store.configureFor(legacy, { appearance: { id: 'fish', version: '1' }, growth }, store.viewFor(legacy).revision, signal())
  await store.confirmAppearanceFor(legacy, restore.pendingAppearance!.requestId, true, '', signal())
  await store.configureFor(second, { growth }, store.viewFor(second).revision, signal())
  const a = await store.growFor(legacy, session, 'grown-stage', 'same-event', store.viewFor(legacy).revision, signal())
  const b = await store.growFor(second, session, 'grown-stage', 'same-event', store.viewFor(second).revision, signal())
  const aDisabled = await store.configureFor(legacy, { growth: { enabled: false } }, a.revision, signal())
  expect(aDisabled).toMatchObject({ appearance: { id: 'fish' }, pendingAppearance: null, growth: { enabled: false } })
  await expect(store.confirmAppearanceFor(legacy, a.pendingAppearance!.requestId, true, '', signal())).rejects.toThrow(/pending|request/)
  expect(store.viewFor(second).pendingAppearance?.requestId).toBe(b.pendingAppearance!.requestId)
  const bCommitted = await store.confirmAppearanceFor(second, b.pendingAppearance!.requestId, true, '', signal())
  expect(bCommitted).toMatchObject({ appearance: { id: 'grown' }, growth: { currentStageId: 'grown-stage' } })
  await store.configureFor(legacy, { growth: { enabled: true } }, aDisabled.revision, signal())
  const aRetry = await store.growFor(legacy, session, 'grown-stage', 'same-event', store.viewFor(legacy).revision, signal())
  const aCommitted = await store.confirmAppearanceFor(legacy, aRetry.pendingAppearance!.requestId, true, '', signal())
  expect(aCommitted).toMatchObject({ appearance: { id: 'grown' }, growth: { currentStageId: 'grown-stage' } })
  expect(await store.growFor(second, session, 'grown-stage', 'same-event', b.revision, signal())).toEqual(bCommitted)
  const disk: unknown = readDbJson(path)
  const expectedEvents = [{ id: 'same-event', targetStageId: 'grown-stage' }]
  expect(disk).toHaveProperty(['pets', legacy, 'processedGrowthEvents'], expectedEvents)
  expect(disk).toHaveProperty(['pets', second, 'processedGrowthEvents'], expectedEvents)
  store.dispose()
})

it('removes a pet without deleting shared assets and rejects its late confirmation', async () => {
  const { root, path, store, second } = await fixture()
  const pending = await store.importAppearanceFor(second, manifest('new-shape'), files(), store.viewFor(second).revision, signal())
  const assets = await readdir(join(root, 'assets'))
  await store.removePet(second, store.collectionView().revision, signal())
  await expect(store.confirmAppearanceFor(second, pending.pendingAppearance!.requestId, true, '', signal())).rejects.toThrow(/pet|unknown|removed/i)
  expect(() => store.viewFor(second)).toThrow(/pet|unknown|removed/i)
  expect(store.viewFor(legacy).appearance?.id).toBe('fish')
  expect(await readdir(join(root, 'assets'))).toEqual(assets)
  expect((readDbJson(path) as { pets: Record<string, PetState> }).pets).not.toHaveProperty(second)
  store.dispose()
})

it('does not resurrect a pet when removal waits behind an in-flight confirmation', async () => {
  const { path, store, second } = await fixture()
  const pending = await store.importAppearanceFor(second, manifest('changing'), files(), store.viewFor(second).revision, signal())
  let loaded!: () => void, resume!: () => void
  const loadedGate = new Promise<void>((resolve) => { loaded = resolve })
  const resumeGate = new Promise<void>((resolve) => { resume = resolve })
  // oxlint-disable-next-line typescript/unbound-method -- The original instance is explicitly supplied with .call below.
  const original = PetAssets.prototype.load
  vi.spyOn(PetAssets.prototype, 'load').mockImplementationOnce(async function (this: PetAssets, id, version) {
    const actual = await original.call(this, id, version); loaded(); await resumeGate; return actual
  })
  const confirmation = store.confirmAppearanceFor(second, pending.pendingAppearance!.requestId, true, '', signal())
  await loadedGate
  const removal = store.removePet(second, store.collectionView().revision, signal())
  resume()
  expect(await confirmation).toMatchObject({ appearance: { id: 'changing' } })
  await removal
  await expect(store.confirmAppearanceFor(second, pending.pendingAppearance!.requestId, true, '', signal())).rejects.toThrow(/pet|unknown|removed/i)
  expect((readDbJson(path) as { pets: Record<string, PetState> }).pets).not.toHaveProperty(second)
  store.dispose()
})
