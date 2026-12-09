import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { PetStore } from '../src/store.ts'
import type { PetId } from '../src/types.ts'

// Installing, hashing, and removing the 115-action built-in asset pack can exceed
// Vitest's 5s default under parallel `forks` disk I/O contention.
it('prepares the complete built-in appearance only after an explicit CAS request and retains the old state on rejection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-built-in-pet-'))
  const path = join(root, 'pet.json')
  const store = await PetStore.open(path)
  const signal = new AbortController().signal
  try {
    const before = await readFile(path, 'utf8')
    const id = brandString<PetId>('avenlo-pet')
    await expect(store.importBuiltinPetAppearance(id, 999, signal)).rejects.toThrow(/revision|冲突/)
    expect(await readFile(path, 'utf8')).toBe(before)
    const pending = await store.importBuiltinPetAppearance(id, store.view().revision, signal)
    expect(pending.pendingAppearance?.actions).toHaveLength(115)
    expect(pending.appearance).toBeNull()
    expect(await readFile(path, 'utf8')).toBe(before)
    await store.confirmAppearanceFor(id, pending.pendingAppearance!.requestId, false, 'decode failed', signal)
    expect(store.view().appearance).toBeNull()
    expect(await readFile(path, 'utf8')).toBe(before)
  } finally {
    await store.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
