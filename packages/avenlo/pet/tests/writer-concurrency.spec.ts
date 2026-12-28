import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { closeAllPetCoreDbs, openPetCoreDb } from '../src/core-db-client.ts'
import { PetStore } from '../src/store.ts'
import { readPetStatePayload } from '../src/store-runtime-views.ts'
import type { PetCommandId, PetId, PetView, PlaybackId, PlaybackRecord } from '../src/types.ts'

const roots: string[] = [], stores: PetStore[] = []
const legacy = brandString<PetId>('avenlo-pet'), session = SessionId('writer-root')
const signal = () => new AbortController().signal
afterEach(async () => {
  vi.restoreAllMocks(); vi.useRealTimers()
  for (const store of stores.splice(0)) await store.close()
  closeAllPetCoreDbs()
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-writer-race-')) throw new Error('cleanup outside fixture')
    await rm(root, { recursive: true, force: true })
  }
})
function pauseNextPersist(store: PetStore): { enteredGate: Promise<void>; resume: () => void; restore: () => void } {
  let entered!: () => void, resume!: () => void
  const enteredGate = new Promise<void>((resolve) => { entered = resolve })
  const resumeGate = new Promise<void>((resolve) => { resume = resolve })
  const rawPersist: unknown = Reflect.get(store, 'persistCollection')
  if (typeof rawPersist !== 'function') throw new Error('missing persistCollection')
  let intercepted = false
  Reflect.set(store, 'persistCollection', async (...args: unknown[]): Promise<void> => {
    if (!intercepted) { intercepted = true; entered(); await resumeGate }
    await Promise.resolve(Reflect.apply(rawPersist, store, args))
  })
  return { enteredGate, resume, restore: () => { Reflect.set(store, 'persistCollection', rawPersist) } }
}
function budgetSize(view: PetView): number {
  const value: PetView = {
    ...view,
    renderer: { generation: Number.MAX_SAFE_INTEGER, ready: false },
    command: view.command === null ? null : {
      ...view.command, status: 'cancelled', createdAt: Number.MAX_SAFE_INTEGER, updatedAt: Number.MAX_SAFE_INTEGER,
      endedAt: Number.MAX_SAFE_INTEGER, cancelRequestedAt: Number.MAX_SAFE_INTEGER,
      reason: '\\'.repeat(256), cancelReason: 'renderer-invalidated', rendererTerminalReported: false,
    },
  }
  return Buffer.byteLength(JSON.stringify({ domain: 'avenlo-pet', scope: { kind: 'global' }, value }))
}
function command(view: PetView, commandId: string): PlaybackRecord {
  return { petId: legacy, sessionId: session, commandId: brandString<PetCommandId>(commandId),
    playbackId: brandString<PlaybackId>(`pb-${'z'.repeat(11)}-${'z'.repeat(11)}`),
    name: 'wave', appearanceRevision: view.appearance!.revision, rendererGeneration: 1,
    status: 'accepted', createdAt: 1, updatedAt: 1, rendererTerminalReported: false }
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-writer-race-')); roots.push(root)
  const path = join(root, 'avenlo-core.sqlite'), probe = await PetStore.open(path); stores.push(probe)
  const manifest = JSON.stringify({ id: 'fish', version: '1', actions: [
    { name: 'idle', file: 'idle.webm', role: 'idle' }, { name: 'wave', file: 'wave.webm', role: 'action' },
  ] })
  const files = ['idle.webm', 'wave.webm'].map(path => ({ path, dataBase64: Buffer.from(`synthetic-${path}`).toString('base64') }))
  const pending = await probe.importAppearance(manifest, files, probe.view().revision, signal())
  await probe.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal())
  await probe.configure({ enabled: true }, probe.view().revision, signal())
  const view = probe.view()
  await probe.close()
  return { path, view }
}

it.each(['new', 'replacement'] as const)('does not accept a %s command while that pet has an atomic writer in progress', async (kind) => {
  const { path, view } = await fixture()
  const name = '肥'.repeat(21), longId = 'x'.repeat(120)
  const next = { ...view, profile: { ...view.profile, name } }
  const proposed = command(view, longId)
  const previous = kind === 'replacement' ? command(view, 'a') : null
  const budget = Math.max(budgetSize({ ...view, command: proposed }), budgetSize({ ...next, command: previous }) + 10) + 1
  expect(budget).toBeLessThan(budgetSize({ ...next, command: proposed }))
  const store = await PetStore.open(path, { maxSnapshotBytes: budget }); stores.push(store)
  store.rendererReady(null, store.view().renderer.generation)
  if (kind === 'replacement') store.play(session, 'wave', view.appearance!.revision, brandString<PetCommandId>('a'))
  const added = await store.addPet(legacy, '另一只', store.collectionView().revision, signal())
  const other = store.viewFor(added.petId)
  store.rendererReadyFor(added.petId, null, other.renderer.generation)
  const gate = pauseNextPersist(store)
  const update = store.configure({ profile: { name } }, view.revision, signal()).then(value => ({ value }), (error: unknown) => ({ error }))
  try {
    const first = await Promise.race([gate.enteredGate.then(() => 'writer' as const), update.then(() => 'settled' as const)])
    expect(first).toBe('writer')
    expect(() => store.play(session, 'wave', view.appearance!.revision, brandString<PetCommandId>(longId))).toThrow(/commit|busy|retry|写入|稍后/i)
    expect(store.playFor(added.petId, session, 'wave', other.appearance!.revision, brandString<PetCommandId>('other'))).toMatchObject({ petId: added.petId, status: 'accepted' })
    gate.resume()
    expect(await update).toMatchObject({ value: { profile: { name } } })
    const disk: unknown = JSON.parse(readPetStatePayload(openPetCoreDb(path)) ?? '{}')
    expect(disk).toHaveProperty(['pets', legacy, 'profile', 'name'], name)
  } finally { gate.restore(); gate.resume(); await update }
})

it('accepts existing command receipts during a writer without misreporting its committed result', async () => {
  const { path } = await fixture()
  const store = await PetStore.open(path); stores.push(store)
  const initial = store.view(); store.rendererReady(null, initial.renderer.generation)
  const record = store.play(session, 'wave', initial.appearance!.revision, brandString<PetCommandId>('existing'))
  const gate = pauseNextPersist(store)
  const update = store.configure({ profile: { name: '写入时收到回执' } }, initial.revision, signal()).then(value => ({ value }), (error: unknown) => ({ error }))
  try {
    await gate.enteredGate
    expect(store.report({ ...record, status: 'playing' })).toBe('ok')
    expect(store.stop()?.cancelRequestedAt).toBeTypeOf('number')
    expect(store.report({ ...record, status: 'cancelled' })).toBe('ok')
    gate.resume()
    expect(await update).toMatchObject({ value: { profile: { name: '写入时收到回执' }, command: { status: 'cancelled', rendererTerminalReported: true } } })
  } finally { gate.restore(); gate.resume(); await update }
})

it('does not accept a new command for a pet while its removal writer is in progress', async () => {
  const { path } = await fixture()
  const store = await PetStore.open(path); stores.push(store)
  const added = await store.addPet(legacy, '待删除', 0, signal()), view = store.viewFor(added.petId)
  store.rendererReadyFor(added.petId, null, view.renderer.generation)
  const gate = pauseNextPersist(store)
  const removal = store.removePet(added.petId, added.collection.revision, signal())
    .then(value => ({ value }), (error: unknown) => ({ error }))
  try {
    await gate.enteredGate
    expect(() => store.playFor(added.petId, session, 'wave', view.appearance!.revision, brandString<PetCommandId>('during-removal'))).toThrow(/commit|busy|retry|写入|稍后/i)
    gate.resume()
    expect(await removal).toMatchObject({ value: { pets: [{ petId: legacy }] } })
    expect(() => store.viewFor(added.petId)).toThrow(/unknown|removed/i)
  } finally { gate.restore(); gate.resume(); await removal }
})
