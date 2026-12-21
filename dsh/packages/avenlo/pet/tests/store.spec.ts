import { mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import { closeAllPetCoreDbs, openPetCoreDb, runSerializedForPetDb } from '../src/core-db-client.ts'
import { PetStore } from '../src/store.ts'
import { readPetStatePayload, writePetStatePayload } from '../src/store-runtime-views.ts'
import { PetAssets } from '../src/assets.ts'
import type { PetCommandId, PetLimits } from '../src/types.ts'

const roots: string[] = []
const openedStores: PetStore[] = []
afterEach(async () => {
  vi.restoreAllMocks(); vi.useRealTimers()
  for (const store of openedStores.splice(0)) await store.close()
  closeAllPetCoreDbs()
  for (const root of roots.splice(0)) { if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-pet-')) throw new Error('cleanup outside fixture'); await rm(root, { recursive: true, force: true }) }
})
const signal = () => new AbortController().signal
const session = SessionId('pet-root')
const manifest = (id = 'fish', version = '1') => JSON.stringify({ id, version, actions: [{ name: '静止', file: 'idle.webm', role: 'idle' }, { name: '招手', file: 'wave.webm', role: 'action' }] })
const files = () => ['idle.webm', 'wave.webm'].map(path => ({ path, dataBase64: Buffer.from('synthetic-video-' + path).toString('base64') }))
function readDbText(path: string): string {
  const raw = readPetStatePayload(openPetCoreDb(path))
  if (raw === undefined) throw new Error('pet_state missing')
  return raw
}
async function openPet(path: string, limits: Partial<PetLimits> = {}) {
  const store = await PetStore.open(path, limits)
  openedStores.push(store)
  return store
}
async function fixture(limits: Partial<PetLimits> = {}) { const root = await mkdtemp(join(tmpdir(), 'avenlo-pet-')); roots.push(root); const path = join(root, 'avenlo-core.sqlite'); return { root, path, store: await openPet(path, limits) } }
async function ready(store: PetStore) {
  await store.importAppearance(manifest(), files(), store.view().revision, signal())
  await store.confirmAppearance(store.view().pendingAppearance!.requestId, true, '', signal())
  await store.configure({ enabled: true, boundSessionId: session }, store.view().revision, signal())
  store.rendererReady(session, store.view().renderer.generation)
}
async function selectedGrowthStage(store: PetStore) {
  await ready(store)
  await store.importAppearance(manifest('grown'), files(), store.view().revision, signal())
  await store.confirmAppearance(store.view().pendingAppearance!.requestId, true, '', signal())
  await store.configure({ appearance: { id: 'fish', version: '1' }, growth: { enabled: true, stages: [
    { id: 'young', label: '幼年', appearanceId: 'fish', appearanceVersion: '1' },
    { id: 'grown', label: '成年', appearanceId: 'grown', appearanceVersion: '1' },
  ] } }, store.view().revision, signal())
  await store.confirmAppearance(store.view().pendingAppearance!.requestId, true, '', signal())
  await store.configure({ growth: { currentStageId: 'young' } }, store.view().revision, signal())
}

it('initializes the dsh-pet 462px size while preserving an existing user placement on reopen', async () => {
  const { store, path } = await fixture()
  expect(store.view().profile.sizePercent).toBe(20)
  expect(store.view().placement).toMatchObject({ width: 462, height: 462 })
  const placement = { x: -50, y: 10, width: 180, height: 200 }
  await store.configure({ placement }, store.view().revision, signal())
  const reopened = await openPet(path)
  expect(reopened.view().placement).toEqual(placement)
  reopened.dispose()
  store.dispose()
})

it('reopens the legacy pet in format2 without persisting playback or renderer', async () => {
  const { store, path } = await fixture(); await ready(store)
  const command = store.play(session, '招手', store.view().appearance!.revision, brandString<PetCommandId>('c1'))
  expect(command.status).toBe('accepted')
  const reopened = await openPet(path)
  expect(reopened.view()).toMatchObject({ enabled: true, boundSessionId: session, appearance: { id: 'fish', actions: [{ name: '静止' }, { name: '招手' }] }, command: null, renderer: { ready: false } })
  const disk: unknown = JSON.parse(readDbText(path))
  expect(disk).toMatchObject({ format: 2, revision: 0, pets: { 'avenlo-pet': { format: 1, appearance: { id: 'fish' } } } })
  expect(disk).not.toHaveProperty('command'); expect(disk).not.toHaveProperty('renderer'); expect(disk).not.toHaveProperty('persona')
  expect(disk).not.toHaveProperty('pets.avenlo-pet.command')
  expect(disk).not.toHaveProperty('pets.avenlo-pet.renderer')
  expect(disk).not.toHaveProperty('pets.avenlo-pet.persona')
  store.dispose(); reopened.dispose()
})
it('rejects stale CAS and aborted commits while preserving exact durable bytes', async () => {
  const { store, path } = await fixture(); const before = readDbText(path)
  await expect(store.configure({ enabled: true }, 99, signal())).rejects.toThrow(/revision|冲突/)
  const aborted = new AbortController(); aborted.abort(new Error('cancelled'))
  await expect(store.configure({ enabled: true }, 0, aborted.signal)).rejects.toThrow(/cancelled/)
  expect(readDbText(path)).toBe(before)
})
it('serializes two store instances under CAS without losing the first commit', async () => {
  const { store, path } = await fixture(); const other = await openPet(path)
  await store.configure({ placement: { x: -50, y: 10, width: 180, height: 200 } }, 0, signal())
  await expect(other.configure({ enabled: true }, 0, signal())).rejects.toThrow(/revision|冲突/)
  expect((await openPet(path)).view().placement.x).toBe(-50)
})
it('fails closed on corrupt durable format and never overwrites it', async () => {
  const { path } = await fixture()
  const db = openPetCoreDb(path)
  writePetStatePayload(db, 0, '{"format":99}')
  db.close()
  await expect(openPet(path)).rejects.toThrow(/format/)
  expect(readDbText(path)).toBe('{"format":99}')
})
it('keeps the selected appearance when replacement assets are missing, unsafe or oversized', async () => {
  const { store, path } = await fixture(); await ready(store)
  const before = readDbText(path), view = store.view()
  await expect(store.importAppearance(manifest('new'), files().slice(0, 1), view.revision, signal())).rejects.toThrow(/missing/)
  await expect(store.importAppearance(manifest('new'), [{ path: '../escape.webm', dataBase64: 'YQ==' }], view.revision, signal())).rejects.toThrow(/path/)
  await expect(store.configure({ appearance: { id: 'missing', version: '1' } }, view.revision, signal())).rejects.toThrow()
  expect(readDbText(path)).toBe(before); expect(store.view().appearance).toEqual(view.appearance)
})
it('grows only through user configured stages and deduplicates event identities', async () => {
  const { store, path } = await fixture(); await ready(store)
  await store.importAppearance(manifest('grown'), files(), store.view().revision, signal())
  await store.confirmAppearance(store.view().pendingAppearance!.requestId, true, '', signal())
  await store.configure({ appearance: { id: 'fish', version: '1' }, growth: { enabled: true, stages: [{ id: 'grown-stage', label: '用户阶段', appearanceId: 'grown', appearanceVersion: '1' }] } }, store.view().revision, signal())
  await store.confirmAppearance(store.view().pendingAppearance!.requestId, true, '', signal())
  const expected = store.view().revision
  await store.grow(session, 'grown-stage', 'event-1', expected, signal())
  const grown = await store.confirmAppearance(store.view().pendingAppearance!.requestId, true, '', signal())
  expect(grown.appearance?.id).toBe('grown'); expect(grown.growth.currentStageId).toBe('grown-stage')
  expect(await store.grow(session, 'grown-stage', 'event-1', expected, signal())).toEqual(grown)
  await expect(store.grow(session, 'invented', 'event-2', grown.revision, signal())).rejects.toThrow(/stage/)
  expect((await openPet(path)).view().growth.currentStageId).toBe('grown-stage')
})
it('changes the selected stage mapping only after the new appearance is confirmed', async () => {
  const { store, path } = await fixture(); await selectedGrowthStage(store)
  const before = readDbText(path)
  const stages = [
    { id: 'young', label: '幼年', appearanceId: 'grown', appearanceVersion: '1' },
    { id: 'grown', label: '成年', appearanceId: 'grown', appearanceVersion: '1' },
  ]
  const pending = await store.configure({ growth: { stages } }, store.view().revision, signal())
  expect(pending).toMatchObject({ appearance: { id: 'fish' }, growth: { currentStageId: 'young', stages: [
    { id: 'young', appearanceId: 'fish' }, { id: 'grown', appearanceId: 'grown' },
  ] }, pendingAppearance: { id: 'grown' } })
  expect(readDbText(path)).toBe(before)
  await store.confirmAppearance(pending.pendingAppearance!.requestId, false, 'decode failed', signal())
  expect(readDbText(path)).toBe(before)
  expect(store.view()).toMatchObject({ appearance: { id: 'fish' }, growth: { currentStageId: 'young', stages: [
    { id: 'young', appearanceId: 'fish' }, { id: 'grown', appearanceId: 'grown' },
  ] }, pendingAppearance: null })
  const retry = await store.configure({ growth: { stages } }, store.view().revision, signal())
  const committed = await store.confirmAppearance(retry.pendingAppearance!.requestId, true, '', signal())
  expect(committed).toMatchObject({ appearance: { id: 'grown' }, growth: { currentStageId: 'young', stages }, pendingAppearance: null })
  const reopened = await openPet(path)
  expect(reopened.view()).toMatchObject({ appearance: { id: 'grown' }, growth: { currentStageId: 'young', stages } })
  reopened.dispose(); store.dispose()
})
it('lets the owner turn off growth and revoke its pending candidate when no renderer is ready', async () => {
  const { store, path } = await fixture(); await selectedGrowthStage(store)
  expect(store.view().renderer.ready).toBe(false)
  const candidate = await store.grow(session, 'grown', 'cancelled-event', store.view().revision, signal())
  const requestId = candidate.pendingAppearance!.requestId
  await expect(store.configure({ growth: { enabled: false } }, candidate.revision + 1, signal())).rejects.toThrow(/revision/)
  expect(store.view().pendingAppearance?.requestId).toBe(requestId)
  const disabled = await store.configure({ growth: { enabled: false } }, candidate.revision, signal())
  expect(disabled).toMatchObject({ enabled: true, appearance: { id: 'fish' }, growth: { enabled: false, currentStageId: 'young' }, pendingAppearance: null })
  await expect(store.confirmAppearance(requestId, true, '', signal())).rejects.toThrow(/pending|request/)
  const reopened = await openPet(path)
  expect(reopened.view()).toMatchObject({ appearance: { id: 'fish' }, growth: { enabled: false, currentStageId: 'young' } })
  reopened.dispose()
  await store.configure({ growth: { enabled: true } }, disabled.revision, signal())
  const retry = await store.grow(session, 'grown', 'cancelled-event', store.view().revision, signal())
  expect(retry.pendingAppearance?.id).toBe('grown')
  store.dispose()
})
it('lets the owner adjust stage settings while revoking an obsolete growth candidate', async () => {
  const { store } = await fixture(); await selectedGrowthStage(store)
  const candidate = await store.grow(session, 'grown', 'old-event', store.view().revision, signal())
  const stages = [
    { id: 'young', label: '幼年', appearanceId: 'fish', appearanceVersion: '1' },
    { id: 'grown', label: '新名称', appearanceId: 'grown', appearanceVersion: '1' },
  ]
  const adjusted = await store.configure({ growth: { stages } }, candidate.revision, signal())
  expect(adjusted).toMatchObject({ appearance: { id: 'fish' }, growth: { currentStageId: 'young', stages }, pendingAppearance: null })
  await expect(store.confirmAppearance(candidate.pendingAppearance!.requestId, true, '', signal())).rejects.toThrow(/pending|request/)
  store.dispose()
})
it('revokes a growth confirmation still validating assets when the owner disables growth', async () => {
  const { store, path } = await fixture(); await selectedGrowthStage(store)
  const candidate = await store.grow(session, 'grown', 'racing-event', store.view().revision, signal())
  let loaded!: () => void, resume!: () => void
  const loadedGate = new Promise<void>((resolve) => { loaded = resolve })
  const resumeGate = new Promise<void>((resolve) => { resume = resolve })
  // oxlint-disable-next-line typescript/unbound-method -- The original instance is explicitly supplied with .call below.
  const original = PetAssets.prototype.load
  vi.spyOn(PetAssets.prototype, 'load').mockImplementationOnce(async function (this: PetAssets, id, version) {
    const actual = await original.call(this, id, version); loaded(); await resumeGate; return actual
  })
  const confirmation = store.confirmAppearance(candidate.pendingAppearance!.requestId, true, '', signal())
    .then(value => ({ value }), (error: unknown) => ({ error }))
  await loadedGate
  const disabling = store.configure({ growth: { enabled: false } }, candidate.revision, signal())
    .then(value => ({ value }), (error: unknown) => ({ error }))
  resume()
  const confirmed = await confirmation
  if (!('error' in confirmed)) throw new Error('Expected concurrent appearance confirmation to fail')
  expect(confirmed.error).toBeInstanceOf(Error)
  expect(await disabling).toMatchObject({ value: { appearance: { id: 'fish' }, growth: { enabled: false, currentStageId: 'young' }, pendingAppearance: null } })
  const reopened = await openPet(path)
  expect(reopened.view()).toMatchObject({ appearance: { id: 'fish' }, growth: { enabled: false, currentStageId: 'young' } })
  reopened.dispose(); store.dispose()
})
it('keeps an imported appearance candidate when the owner tries to disable growth', async () => {
  const { store, path } = await fixture(); await ready(store)
  await store.configure({ growth: { enabled: true } }, store.view().revision, signal())
  const before = readDbText(path)
  const candidate = await store.importAppearance(manifest('imported'), files(), store.view().revision, signal())
  const requestId = candidate.pendingAppearance!.requestId
  await expect(store.configure({ growth: { enabled: false } }, candidate.revision, signal())).rejects.toThrow(/pending/)
  expect(store.view()).toMatchObject({ appearance: { id: 'fish' }, growth: { enabled: true }, pendingAppearance: { requestId, id: 'imported' } })
  expect(readDbText(path)).toBe(before)
  const confirmed = await store.confirmAppearance(requestId, true, '', signal())
  expect(confirmed).toMatchObject({ appearance: { id: 'imported' }, growth: { enabled: true }, pendingAppearance: null })
  store.dispose()
})
it('keeps an existing stage selected when applying its installed appearance directly', async () => {
  const { store } = await fixture()
  await selectedGrowthStage(store)
  const before = store.view()
  const updated = await store.configure({ appearance: { id: 'fish', version: '1' } }, before.revision, signal())
  expect(updated.growth.currentStageId).toBe('young')
  expect(updated.growth.stages).toEqual(before.growth.stages)
})

it('keeps an explicit appearance candidate when the owner tries to adjust a stage', async () => {
  const { store, path } = await fixture(); await selectedGrowthStage(store)
  const before = readDbText(path)
  const candidate = await store.configure({ appearance: { id: 'grown', version: '1' } }, store.view().revision, signal())
  const requestId = candidate.pendingAppearance!.requestId
  const stages = [{ id: 'young', label: '新名称', appearanceId: 'fish', appearanceVersion: '1' }]
  await expect(store.configure({ growth: { stages } }, candidate.revision, signal())).rejects.toThrow(/pending/)
  expect(store.view()).toMatchObject({ appearance: { id: 'fish' }, growth: { currentStageId: 'young' }, pendingAppearance: { requestId, id: 'grown' } })
  expect(readDbText(path)).toBe(before)
  const confirmed = await store.confirmAppearance(requestId, true, '', signal())
  expect(confirmed).toMatchObject({ appearance: { id: 'grown' }, growth: { currentStageId: 'grown' }, pendingAppearance: null })
  store.dispose()
})
it('does not revoke an import confirmation in progress when growth is disabled', async () => {
  const { store } = await fixture(); await ready(store)
  await store.configure({ growth: { enabled: true } }, store.view().revision, signal())
  const candidate = await store.importAppearance(manifest('imported'), files(), store.view().revision, signal())
  let loaded!: () => void, resume!: () => void
  const loadedGate = new Promise<void>((resolve) => { loaded = resolve })
  const resumeGate = new Promise<void>((resolve) => { resume = resolve })
  // oxlint-disable-next-line typescript/unbound-method -- The original instance is explicitly supplied with .call below.
  const original = PetAssets.prototype.load
  vi.spyOn(PetAssets.prototype, 'load').mockImplementationOnce(async function (this: PetAssets, id, version) {
    const actual = await original.call(this, id, version); loaded(); await resumeGate; return actual
  })
  const confirmation = store.confirmAppearance(candidate.pendingAppearance!.requestId, true, '', signal())
    .then(value => ({ value }), (error: unknown) => ({ error }))
  await loadedGate
  const disabling = store.configure({ growth: { enabled: false } }, candidate.revision, signal())
    .then(value => ({ value }), (error: unknown) => ({ error }))
  resume()
  expect(await confirmation).toMatchObject({ value: { appearance: { id: 'imported' }, growth: { enabled: true } } })
  const disabled = await disabling
  if (!('error' in disabled)) throw new Error('Expected concurrent growth disable to fail')
  expect(disabled.error).toBeInstanceOf(Error)
  expect(store.view()).toMatchObject({ appearance: { id: 'imported' }, growth: { enabled: true }, pendingAppearance: null })
  store.dispose()
})
it.each(['selection', 'mapping'] as const)('lets the owner cancel an uncommitted growth %s candidate', async (kind) => {
  const { store } = await fixture(); await selectedGrowthStage(store)
  const growth = kind === 'selection' ? { currentStageId: 'grown' } : { stages: [
    { id: 'young', label: '幼年', appearanceId: 'grown', appearanceVersion: '1' },
    { id: 'grown', label: '成年', appearanceId: 'grown', appearanceVersion: '1' },
  ] }
  const candidate = await store.configure({ growth }, store.view().revision, signal())
  const requestId = candidate.pendingAppearance!.requestId
  const disabled = await store.configure({ growth: { enabled: false } }, candidate.revision, signal())
  expect(disabled).toMatchObject({ appearance: { id: 'fish' }, growth: { enabled: false, currentStageId: 'young' }, pendingAppearance: null })
  await expect(store.confirmAppearance(requestId, true, '', signal())).rejects.toThrow(/pending|request/)
  store.dispose()
})
it('commits a new appearance only after decode confirmation and preserves last-good on failure or restart', async () => {
  const { store, path } = await fixture(); await ready(store)
  const before = readDbText(path)
  const pending = await store.importAppearance(manifest('broken'), files(), store.view().revision, signal())
  expect(pending.appearance?.id).toBe('fish'); expect(pending.pendingAppearance?.id).toBe('broken')
  expect(readDbText(path)).toBe(before)
  expect((await openPet(path)).view().appearance?.id).toBe('fish')
  await store.confirmAppearance(pending.pendingAppearance!.requestId, false, 'decode failed', signal())
  expect(store.view().pendingAppearance).toBeNull(); expect(store.view().appearance?.id).toBe('fish')
  expect(readDbText(path)).toBe(before)
  await expect(store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal())).rejects.toThrow(/pending|request/)
})
it('requires current renderer readiness and appearance revision; local owner and root identities are both accepted', async () => {
  const { store } = await fixture(); await ready(store)
  const view = store.view(), commandId = brandString<PetCommandId>('c')
  expect(() => store.play(SessionId('other'), '招手', -1, commandId)).toThrow(/revision/)
  const other = store.play(SessionId('other'), '招手', view.appearance!.revision, commandId)
  expect(other.sessionId).toBe('other')
  store.stop()
  expect(store.view().command).toMatchObject({ status: 'accepted', rendererTerminalReported: false })
  expect(store.view().command?.cancelRequestedAt).toBeTypeOf('number')
  store.rendererDetached(view.renderer.generation)
  expect(store.report({ ...other, status: 'ended' })).toBe('identity-mismatch')
  expect(() => store.rendererReady(session, view.renderer.generation)).toThrow(/generation/)
})
it('serves only admitted action names and bounds the complete own-domain result', async () => {
  const { store, root } = await fixture(); await ready(store)
  const asset = await store.asset('fish', '1', '招手', signal())
  expect(asset).toMatchObject({ mime: 'video/webm', dataBase64: files()[1]!.dataBase64 })
  expect(asset.digest).toMatch(/^[0-9a-f]{64}$/)
  expect(JSON.stringify(store.view())).not.toContain(root)
  await expect(store.asset('fish', '1', '../pet.json', signal())).rejects.toThrow()
  const bounded = await openPet(join(root, 'small.sqlite'), { maxSnapshotBytes: 1000 })
  await expect(bounded.configure({ growth: { stages: Array.from({ length: 10 }, (_, i) => ({ id: `stage-${i}`, label: '汉'.repeat(100), appearanceId: 'fish', appearanceVersion: '1' })) } }, 0, signal())).rejects.toThrow(/byte|limit|上限/)
})

it('keeps the prepared renderer lease when one confirmed update also changes binding and enabled', async () => {
  const { store } = await fixture(); await ready(store)
  await store.importAppearance(manifest('second'), files(), store.view().revision, signal())
  await store.confirmAppearance(store.view().pendingAppearance!.requestId, true, '', signal())
  const candidate = await store.configure({ appearance: { id: 'fish', version: '1' }, boundSessionId: SessionId('second-root'), enabled: false }, store.view().revision, signal())
  const lease = candidate.renderer.generation
  const committed = await store.confirmAppearance(candidate.pendingAppearance!.requestId, true, '', signal())
  expect(committed.renderer.generation).toBe(lease)
  expect(committed).toMatchObject({ enabled: false, boundSessionId: 'second-root', appearance: { id: 'fish' }, pendingAppearance: null })
})

it('prechecks the complete settings projection with an old command before writing anything', async () => {
  const { store, path } = await fixture({ maxSnapshotBytes: 2000 }); await ready(store)
  store.play(session, '招手', store.view().appearance!.revision, brandString<PetCommandId>('budget-command'))
  const before = store.view(), bytes = readDbText(path)
  const size = (value: typeof before) => Buffer.byteLength(JSON.stringify({ domain: 'avenlo-pet', scope: { kind: 'global' }, value }))
  const candidates = Array.from({ length: 16 }, (_, i) => Array.from({ length: i + 1 }, (_, index) => ({
    id: `stage-${index}`, label: '汉'.repeat(30), appearanceId: 'fish', appearanceVersion: '1',
  })))
  const stages = candidates.find((stages) => {
    const next = { ...before, revision: before.revision + 1, growth: { ...before.growth, stages } }
    return size(next) > 2000 && size({ ...next, command: null }) < 2000
  })
  expect(stages).toBeDefined()
  await expect(store.configure({ growth: { stages: stages! } }, before.revision, signal())).rejects.toThrow(/byte|limit/)
  expect(readDbText(path)).toBe(bytes); expect(store.view()).toEqual(before)
})

it('rejects an action that cannot retain its largest permitted receipt before creating a command', async () => {
  const { store, path } = await fixture({ maxSnapshotBytes: 1000 }); await ready(store)
  const before = store.view(), bytes = readDbText(path)
  expect(() => store.play(session, '招手', before.appearance!.revision, brandString<PetCommandId>('x'.repeat(128)))).toThrow(/byte|limit/)
  expect(store.view()).toEqual(before); expect(readDbText(path)).toBe(bytes)
})

it('rejects an oversized imported projection before installing any immutable package', async () => {
  const { store, path, root } = await fixture({ maxSnapshotBytes: 1000 }); await ready(store)
  const bytes = readDbText(path), before = store.view(), installed = await readdir(join(root, 'assets'))
  const actions = Array.from({ length: 6 }, (_, index) => ({
    name: `${'a'.repeat(100)}${index}`, file: `${index}.webm`, role: index === 0 ? 'idle' : 'action',
  }))
  await expect(store.importAppearance(JSON.stringify({ id: 'oversized-projection', version: '1', actions }), actions.map(action => ({ path: action.file, dataBase64: 'YQ==' })), before.revision, signal())).rejects.toThrow(/byte|limit/)
  expect(store.view()).toEqual(before); expect(readDbText(path)).toBe(bytes)
  expect(await readdir(join(root, 'assets'))).toEqual(installed)
})

it('waits for owned cancelled lock operations before reporting idle', async () => {
  const { store, path } = await fixture(), before = readDbText(path)
  let acquired!: () => void, release!: () => void
  const acquiredGate = new Promise<void>((resolve) => { acquired = resolve })
  const releaseGate = new Promise<void>((resolve) => { release = resolve })
  const holder = runSerializedForPetDb(path, undefined, async () => { acquired(); await releaseGate }, 'pet-state')
  await acquiredGate
  const control = new AbortController(), reason = new Error('owned-cancelled')
  const operation = store.configure({ enabled: true }, 0, control.signal)
  const outcome = operation.then(() => 'unexpected', (error: unknown) => error)
  let settled = false
  const idle = store.idle().then(() => { settled = true })
  try { await Promise.resolve(); await Promise.resolve(); expect(settled).toBe(false) }
  finally { control.abort(reason); release(); await holder; await idle; await outcome }
  expect(await outcome).toBe(reason)
  expect(readDbText(path)).toBe(before)
  store.dispose()
})

it('lets owner disable cancel an uncommitted candidate and rejects its late confirmation', async () => {
  const { store, path } = await fixture(); await ready(store)
  const candidate = await store.importAppearance(manifest('uncommitted'), files(), store.view().revision, signal())
  const disabled = await store.configure({ enabled: false }, candidate.revision, signal())
  expect(disabled).toMatchObject({ enabled: false, pendingAppearance: null, appearance: { id: 'fish' } })
  await expect(store.confirmAppearance(candidate.pendingAppearance!.requestId, true, '', signal())).rejects.toThrow(/pending|request/)
  expect((await openPet(path)).view().appearance?.id).toBe('fish')
})

it('can confirm and ready a disabled unbound carrier without creating a Session or enabling actions', async () => {
  const { store } = await fixture()
  const pending = await store.importAppearance(manifest(), files(), 0, signal())
  const confirmed = await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal())
  const view = store.rendererReady(null, confirmed.renderer.generation)
  expect(view).toMatchObject({ enabled: false, boundSessionId: null, renderer: { ready: true }, appearance: { id: 'fish' } })
  expect(() => store.play(session, '招手', view.appearance!.revision, brandString<PetCommandId>('disabled'))).toThrow(/session|ready|enabled/)
})

it('owns an aborted action until actual terminal receipt and clears its waiting timer', async () => {
  const { store } = await fixture(); await ready(store); vi.useFakeTimers()
  const record = store.play(session, '招手', store.view().appearance!.revision, brandString<PetCommandId>('cancel-and-ack'))
  const control = new AbortController(), waiting = store.waitForCommand(record, control.signal)
  let settled = false
  const result = waiting.then((value) => { settled = true; return value })
  control.abort(new Error('user-abort')); await Promise.resolve()
  expect(settled).toBe(false)
  expect(store.view().command).toMatchObject({ status: 'accepted', rendererTerminalReported: false })
  expect(store.view().command?.cancelRequestedAt).toBeTypeOf('number')
  store.report({ ...record, status: 'cancelled', reason: 'renderer-stopped' })
  expect(await result).toMatchObject({ status: 'cancelled', rendererTerminalReported: true })
  expect(vi.getTimerCount()).toBe(0)
})

it('bounds an aborted disconnected action and returns an explicitly unconfirmed receipt without late side effects', async () => {
  const { store } = await fixture({ actionWaitMs: 20 }); await ready(store); vi.useFakeTimers()
  const record = store.play(session, '招手', store.view().appearance!.revision, brandString<PetCommandId>('cancel-timeout'))
  const control = new AbortController(), waiting = store.waitForCommand(record, control.signal)
  const result = waiting.then(value => ({ value }), (error: unknown) => ({ error }))
  control.abort(new Error('user-abort'))
  await vi.advanceTimersByTimeAsync(20)
  expect(await result).toMatchObject({ value: { status: 'accepted', rendererTerminalReported: false } })
  expect(store.view().command?.cancelRequestedAt).toBeTypeOf('number')
  expect(vi.getTimerCount()).toBe(0)
  store.rendererDetached(store.view().renderer.generation)
  const before = store.view()
  expect(store.report({ ...record, status: 'ended' })).toBe('identity-mismatch')
  expect(store.view()).toEqual(before); store.dispose(); expect(vi.getTimerCount()).toBe(0)
})

it('rejects confirmation when detach revokes the candidate while actual asset validation is awaiting', async () => {
  const { store, path } = await fixture(); await ready(store)
  const candidate = await store.importAppearance(manifest('race-candidate'), files(), store.view().revision, signal())
  const before = readDbText(path)
  let loaded!: () => void, resume!: () => void
  const loadedGate = new Promise<void>((resolve) => { loaded = resolve }), resumeGate = new Promise<void>((resolve) => { resume = resolve })
  // oxlint-disable-next-line typescript/unbound-method -- The original instance is explicitly supplied with .call below.
  const original = PetAssets.prototype.load
  const loadSpy = vi.spyOn(PetAssets.prototype, 'load')
  loadSpy.mockImplementationOnce(async function (this: PetAssets, id, version) {
    const actual = await original.call(this, id, version); loaded(); await resumeGate; return actual
  })
  const confirmation = store.confirmAppearance(candidate.pendingAppearance!.requestId, true, '', signal())
  const outcome = confirmation.then(value => ({ value }), (error: unknown) => ({ error }))
  await loadedGate
  const detached = store.rendererDetached(candidate.renderer.generation)
  resume()
  const confirmationOutcome = await outcome
  expect('error' in confirmationOutcome ? confirmationOutcome.error : undefined).toBeInstanceOf(Error)
  expect(store.view()).toEqual(detached); expect(readDbText(path)).toBe(before)
})

it('preserves detach after the confirmed selection has entered its atomic writer', async () => {
  const { store, path } = await fixture(); await ready(store)
  const candidate = await store.importAppearance(manifest('committing-candidate'), files(), store.view().revision, signal())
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
  const confirmation = store.confirmAppearance(candidate.pendingAppearance!.requestId, true, '', signal())
  try {
    await enteredGate
    const detached = store.rendererDetached(candidate.renderer.generation)
    let readinessError: unknown, actionError: unknown
    try { store.rendererReady(session, detached.renderer.generation) } catch (error) { readinessError = error }
    try { store.play(session, '招手', detached.appearance!.revision, brandString<PetCommandId>('during-commit')) } catch (error) { actionError = error }
    resume()
    const committed = await confirmation
    expect(readinessError).toBeInstanceOf(Error)
    expect(actionError).toBeInstanceOf(Error)
    expect(committed).toMatchObject({ appearance: { id: 'committing-candidate' }, pendingAppearance: null, renderer: { ready: false } })
    // The detached generation could have started resuming A while B was committing; it cannot acknowledge B.
    expect(committed.renderer.generation).toBeGreaterThan(detached.renderer.generation)
    expect(() => store.rendererReady(session, detached.renderer.generation)).toThrow(/generation/)
    expect(committed.command).toBeNull()
    const committedFile: unknown = JSON.parse(readDbText(path))
    expect(committedFile).toMatchObject({ format: 2, pets: { 'avenlo-pet': { appearance: { id: 'committing-candidate' } } } })
    expect(() => store.rendererReady(session, candidate.renderer.generation)).toThrow(/generation/)
  } finally { Reflect.set(store, 'persistCollection', rawPersist); resume() }
})

it('releases committing admission only after a detached atomic writer fails', async () => {
  const { store, path } = await fixture(); await ready(store)
  const candidate = await store.importAppearance(manifest('failing-commit'), files(), store.view().revision, signal())
  const before = readDbText(path)
  let entered!: () => void, resume!: () => void
  const enteredGate = new Promise<void>((resolve) => { entered = resolve })
  const resumeGate = new Promise<void>((resolve) => { resume = resolve })
  const failure = new Error('synthetic atomic writer failure')
  const rawPersist: unknown = Reflect.get(store, 'persistCollection')
  if (typeof rawPersist !== 'function') throw new Error('missing persistCollection')
  Reflect.set(store, 'persistCollection', async () => { entered(); await resumeGate; throw failure })
  const confirmation = store.confirmAppearance(candidate.pendingAppearance!.requestId, true, '', signal())
  const outcome = confirmation.then(value => ({ value }), (error: unknown) => ({ error }))
  try {
    await enteredGate
    const detached = store.rendererDetached(candidate.renderer.generation)
    resume()
    expect(await outcome).toEqual({ error: failure })
    expect(readDbText(path)).toBe(before)
    expect(store.view()).toMatchObject({ appearance: { id: 'fish' }, renderer: { generation: detached.renderer.generation, ready: false }, command: null })
    store.rendererReady(session, detached.renderer.generation)
    expect(store.play(session, '招手', detached.appearance!.revision, brandString<PetCommandId>('after-failed-commit'))).toMatchObject({ status: 'accepted', rendererTerminalReported: false })
  } finally { Reflect.set(store, 'persistCollection', rawPersist); resume() }
})

it('recovers only reserved crash staging and preserves every published asset package', async () => {
  const { store, root } = await fixture(); await ready(store)
  const assetRoot = join(root, 'assets'), published = await readdir(assetRoot)
  const metadata = await readFile(join(assetRoot, published[0]!, '.package.json'), 'utf8')
  const orphan = join(assetRoot, '.import-12345678-1234-4234-8234-123456789abc')
  await mkdir(orphan); await writeFile(join(orphan, 'partial.webm'), 'incomplete synthetic upload')
  const view = await store.importAppearance(manifest('after-crash'), files(), store.view().revision, signal())
  expect(view.pendingAppearance?.id).toBe('after-crash')
  expect(await readdir(assetRoot)).not.toContain('.import-12345678-1234-4234-8234-123456789abc')
  expect(await readFile(join(assetRoot, published[0]!, '.package.json'), 'utf8')).toBe(metadata)
})

it.each(['user-materials', '.import-not-a-uuid'])('never cleans an unknown asset-root directory %s', async (name) => {
  const { store, root, path } = await fixture(); await ready(store)
  const folder = join(root, 'assets', name); await mkdir(folder); await writeFile(join(folder, 'keep.txt'), 'preserve user data')
  const bytes = readDbText(path)
  await expect(store.importAppearance(manifest('reject-unknown'), files(), store.view().revision, signal())).rejects.toThrow(/unexpected|staging|asset/)
  expect(await readFile(join(folder, 'keep.txt'), 'utf8')).toBe('preserve user data')
  expect(readDbText(path)).toBe(bytes)
})

it('refuses staging symlinks and leaves their targets untouched', async () => {
  const { store, root } = await fixture(); await ready(store)
  const target = join(root, 'user-target'), link = join(root, 'assets', '.import-12345678-1234-4234-8234-123456789abc')
  await mkdir(target); await writeFile(join(target, 'keep.txt'), 'outside staging')
  await symlink(target, link, 'junction')
  try {
    await expect(store.importAppearance(manifest('reject-link'), files(), store.view().revision, signal())).rejects.toThrow(/unexpected|staging|symlink|asset/)
    expect(await readFile(join(target, 'keep.txt'), 'utf8')).toBe('outside staging')
  } finally { await unlink(link) }
})

it('accepts up to 140-char Chinese silent notices within the 512-byte cap and notifies silentNotice subscribers', async () => {
  const { store } = await fixture()
  await ready(store)
  const observed: { text: string; noticeId?: string }[] = []
  const unsub = store.subscribeSilentNotices((notice) => {
    observed.push({ text: notice.text, ...(notice.noticeId === undefined ? {} : { noticeId: notice.noticeId }) })
  })

  // 120 Chinese characters = 360 UTF-8 bytes (>256 bytes, <=140 chars, <=512 bytes) -> preserved intact
  const chinese120 = '啊'.repeat(120)
  expect(Buffer.byteLength(chinese120)).toBe(360)
  expect(store.pushSilentNotice(null, chinese120, 6_000, { noticeId: 'cn-120' })).toBe(true)
  expect(observed[0]?.text).toBe(chinese120)
  expect(observed[0]?.noticeId).toBe('cn-120')

  // >140 Chinese characters -> truncated cleanly to <=140 code points and <=512 bytes without rejecting
  const chinese180 = '猫'.repeat(180)
  expect(store.pushSilentNotice(null, chinese180, 6_000, { noticeId: 'cn-180' })).toBe(true)
  const clipped = observed[1]?.text ?? ''
  expect(Array.from(clipped).length).toBeLessThanOrEqual(140)
  expect(Buffer.byteLength(clipped)).toBeLessThanOrEqual(512)
  expect(clipped.endsWith('…')).toBe(true)

  unsub()
})
