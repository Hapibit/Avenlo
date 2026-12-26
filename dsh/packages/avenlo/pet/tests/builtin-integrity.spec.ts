import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { PetAssets } from '../src/assets.ts'
import { defaults } from '../src/config.ts'

it('rejects a changed installed video when it is individually requested', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-builtin-integrity-'))
  try {
    const assets = new PetAssets(root, defaults), signal = new AbortController().signal
    const appearance = await assets.installBuiltin(signal)
    const action = appearance.actions[0]!
    await writeFile(action.absolutePath, 'changed')
    await expect(assets.asset(appearance.id, appearance.version, action.name, signal)).rejects.toThrow(/digest|size/)
  } finally { await rm(root, { recursive: true, force: true }) }
}, 30_000)
