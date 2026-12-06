import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { PetAssets } from '../src/assets.ts'
import { PetStore } from '../src/store.ts'

it('checks the requested clip independently while full package validation still requires all clips', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-pet-action-assets-'))
  const store = await PetStore.open(join(root, 'pet.json'))
  try {
    const assets = new PetAssets(join(root, 'assets'), store.limits)
    const signal = new AbortController().signal
    const idle = Buffer.from('standing fixture').toString('base64')
    const installed = await assets.install(JSON.stringify({ id: 'test-fish', version: '1', actions: [
      { name: 'stand', file: 'idle.webm', role: 'idle' },
      { name: 'wave', file: 'wave.webm', role: 'action' },
    ] }), [{ path: 'idle.webm', dataBase64: idle }, { path: 'wave.webm', dataBase64: 'd2F2ZQ==' }], signal)
    const wave = installed.actions.find(action => action.name === 'wave')
    if (wave === undefined) throw new Error('Missing fixture action')
    await unlink(wave.absolutePath)
    await expect(assets.asset('test-fish', '1', 'stand', signal)).resolves.toMatchObject({ dataBase64: idle })
    await expect(assets.asset('test-fish', '1', 'wave', signal)).rejects.toThrow(/missing.*wave/u)
    await expect(assets.load('test-fish', '1')).rejects.toThrow(/missing.*wave/u)
    await writeFile(installed.idleAction.absolutePath, 'modified video', 'utf8')
    await expect(assets.asset('test-fish', '1', 'stand', signal)).rejects.toThrow(/digest mismatch/u)
  } finally {
    await store.close()
    await rm(root, { recursive: true, force: true })
  }
})
