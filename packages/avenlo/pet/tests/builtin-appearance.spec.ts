import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { closeAllPetCoreDbs, openPetCoreDb } from '../src/core-db-client.ts'
import { PetStore } from '../src/store.ts'
import { readPetStatePayload } from '../src/store-runtime-views.ts'
import type { PetId } from '../src/types.ts'

// Installing, hashing, and removing the 115-action built-in asset pack can exceed
// Vitest's 5s default under parallel `forks` disk I/O contention.
it('prepares the complete built-in appearance only after an explicit CAS request and retains the old state on rejection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-built-in-pet-'))
  const path = join(root, 'avenlo-core.sqlite')
  const store = await PetStore.open(path)
  const db = openPetCoreDb(path)
  const signal = new AbortController().signal
  try {
    const before = readPetStatePayload(db)
    const id = brandString<PetId>('avenlo-pet')
    await expect(store.importBuiltinPetAppearance(id, 999, signal)).rejects.toThrow(/revision|冲突/)
    expect(readPetStatePayload(db)).toBe(before)
    const pending = await store.importBuiltinPetAppearance(id, store.view().revision, signal)
    expect(pending.pendingAppearance?.actions).toHaveLength(115)
    expect(pending.appearance).toBeNull()
    expect(readPetStatePayload(db)).toBe(before)
    await store.confirmAppearanceFor(id, pending.pendingAppearance!.requestId, false, 'decode failed', signal)
    expect(store.view().appearance).toBeNull()
    expect(readPetStatePayload(db)).toBe(before)
  } finally {
    await store.close()
    closeAllPetCoreDbs()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
