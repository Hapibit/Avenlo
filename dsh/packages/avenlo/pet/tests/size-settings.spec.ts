import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { initialState, parseState } from '../src/state.ts'
import { resolveLimits } from '../src/config.ts'
import { PetStore } from '../src/store.ts'
import type { PetId } from '../src/types.ts'

const roots: string[] = [], stores: PetStore[] = []
const legacyId = brandString<PetId>('avenlo-pet')
const signal = () => new AbortController().signal
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-pet-size-')) throw new Error('unsafe fixture cleanup')
    await rm(root, { recursive: true, force: true })
  }
})
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-pet-size-')); roots.push(root)
  const path = join(root, 'pet.json')
  const open = async () => { const store = await PetStore.open(path); stores.push(store); return store }
  return { path, open }
}
function oldState() {
  const state = initialState()
  const { sizePx: _newSetting, ...profile } = state.profile
  return { ...state, profile, revision: 8, placement: { x: -280, y: 45, width: 269, height: 264 } }
}

it('initializes the configured frame width to 462 independently of placement', async () => {
  const { open } = await fixture(), store = await open()
  expect(store.view().profile.sizePx).toBe(462)
})
it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '462'])(
  'rejects invalid configured frame width %s', (sizePx) => {
    const state = initialState()
    expect(() => parseState({ ...state, profile: { ...state.profile, sizePx } }, resolveLimits({}))).toThrow(/profile/)
  },
)
it.each([1, 2])('reads missing sizePx from legacy format %i without resizing or rewriting the pet', async (format) => {
  const { path, open } = await fixture(), old = oldState()
  const raw = Buffer.from(JSON.stringify(format === 1 ? old : { format: 2, revision: 3, pets: { [legacyId]: old } }))
  await writeFile(path, raw)
  const store = await open()
  expect(store.view()).toMatchObject({ revision: 8, profile: { sizePx: 269 }, placement: old.placement })
  if (format === 1) expect(await readFile(`${path}.format1.bak`)).toEqual(raw)
  else expect(await readFile(path)).toEqual(raw)
})
it('retains configured width across runtime resizing, reopen and adding another pet', async () => {
  const { path, open } = await fixture(), store = await open()
  await store.configure({ profile: { sizePx: 462 }, placement: { x: 5, y: 8, width: 213, height: 213 } }, 0, signal())
  expect(store.view().profile.sizePx).toBe(462)
  await store.configure({ placement: { x: 9, y: 12, width: 150, height: 150 } }, 1, signal())
  const added = await store.addPet(legacyId, '第二只', store.collectionView().revision, signal())
  expect(store.viewFor(added.petId).profile.sizePx).toBe(462)
  await store.close()
  const reopened = await open()
  expect(reopened.view()).toMatchObject({ profile: { sizePx: 462 }, placement: { width: 150, height: 150 } })
  const disk: unknown = JSON.parse(await readFile(path, 'utf8'))
  expect(disk).toHaveProperty(['pets', legacyId, 'profile', 'sizePx'], 462)
})
