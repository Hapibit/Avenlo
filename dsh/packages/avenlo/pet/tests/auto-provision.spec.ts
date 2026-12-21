import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { closeAllPetCoreDbs, openPetCoreDb } from '../src/core-db-client.ts'
import { PetStore } from '../src/store.ts'
import { readPetStatePayload, writePetStatePayload } from '../src/store-runtime-views.ts'
import type { PetId } from '../src/types.ts'

describe('PetStore autoProvisionBuiltin', () => {
  it('adds stage 1 once to an untouched installed built-in pet and preserves deliberate removal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-auto-provision-pet-'))
    const path = join(root, 'avenlo-core.sqlite')
    const signal = new AbortController().signal
    try {
      const installed = await PetStore.open(path, { autoProvisionBuiltin: true })
      await installed.close()
      // Reproduce an untouched collection snapshot without stage-1.
      const db = openPetCoreDb(path)
      const raw = readPetStatePayload(db)
      if (raw === undefined) throw new Error('pet_state missing')
      const saved = JSON.parse(raw) as {
        revision: number
        pets: Record<string, { growth: { enabled: boolean; currentStageId: string | null; stages: unknown[] } }>
      }
      const legacy = saved.pets['avenlo-pet']
      if (legacy === undefined) throw new Error('default pet missing')
      legacy.growth = { enabled: false, currentStageId: null, stages: [] }
      writePetStatePayload(db, saved.revision, JSON.stringify(saved))
      db.close()
      const migrated = await PetStore.open(path, { autoProvisionBuiltin: true })
      try {
        expect(migrated.view().growth).toMatchObject({ enabled: false, currentStageId: 'stage-1', stages: [{ id: 'stage-1' }] })
        await migrated.configure({ growth: { stages: [], currentStageId: null } }, migrated.view().revision, signal)
      } finally { await migrated.close() }
      const reopened = await PetStore.open(path, { autoProvisionBuiltin: true })
      try { expect(reopened.view().growth.stages).toEqual([]) }
      finally { await reopened.close() }
    } finally { closeAllPetCoreDbs(); await rm(root, { recursive: true, force: true }) }
  }, 30_000)

  it('automatically installs and enables the 115-action builtin 大肥鱼 on a fresh store', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-auto-provision-pet-'))
    const path = join(root, 'avenlo-core.sqlite')
    const signal = new AbortController().signal
    const store = await PetStore.open(path, { autoProvisionBuiltin: true })
    try {
      const view = store.view()
      expect(view.enabled).toBe(true)
      expect(view.appearance?.id).toBe('dsh-pet-original')
      expect(view.appearance?.actions).toHaveLength(115)
      expect(view.growth).toEqual({ enabled: false, currentStageId: 'stage-1', stages: [
        { id: 'stage-1', label: '阶段 1', appearanceId: 'dsh-pet-original', appearanceVersion: view.appearance?.version },
      ] })

      // If the user explicitly hides the pet, reopening with autoProvisionBuiltin must preserve enabled: false
      const petId = brandString<PetId>('avenlo-pet')
      await store.configureFor(petId, { enabled: false }, view.revision, signal)
      expect(store.view().enabled).toBe(false)
    } finally {
      await store.close()
    }

    const reopened = await PetStore.open(path, { autoProvisionBuiltin: true })
    try {
      expect(reopened.view().enabled).toBe(false)
      expect(reopened.view().appearance?.id).toBe('dsh-pet-original')
      expect(reopened.view().growth.stages.map(stage => stage.id)).toEqual(['stage-1'])
      await reopened.configure({ growth: { stages: [], currentStageId: null } }, reopened.view().revision, signal)
      await reopened.close()
      const afterRemoval = await PetStore.open(path, { autoProvisionBuiltin: true })
      try { expect(afterRemoval.view().growth.stages).toEqual([]) }
      finally { await afterRemoval.close() }
    } finally {
      await reopened.close()
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
})
