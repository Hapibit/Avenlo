import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { PetStore } from '../src/store.ts'
import { closeAllPetCoreDbs } from '../src/core-db-client.ts'
import type { PetId } from '../src/types.ts'

it('rejects a tampered builtin catalog before confirmation and keeps the previous selection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-builtin-confirm-'))
  const store = await PetStore.open(join(root, 'avenlo-core.sqlite'))
  const signal = new AbortController().signal
  try {
    const id = brandString<PetId>('avenlo-pet')
    const pending = await store.importBuiltinPetAppearance(id, 0, signal)
    const [packageDir] = await readdir(join(root, 'assets'))
    const metadata = join(root, 'assets', packageDir!, '.package.json')
    const data = JSON.parse(await readFile(metadata, 'utf8')) as { manifest: { actions: { name: string }[] } }
    const action = data.manifest.actions[1]
    if (action === undefined) throw new Error('missing builtin fixture action')
    action.name += '-tampered'
    await writeFile(metadata, JSON.stringify(data))
    await expect(store.confirmAppearanceFor(id, pending.pendingAppearance!.requestId, true, '', signal)).rejects.toThrow(/builtin.*manifest|builtin.*package/i)
    expect(store.view().appearance).toBeNull()
  } finally { await store.close(); closeAllPetCoreDbs(); await rm(root, { recursive: true, force: true }) }
}, 30_000)
