import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { PetStore } from '../src/store.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { PetId } from '../src/types.ts'

it('fits a 115-name prior appearance and 115-name pending candidate at default budget', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-budget-probe-'))
  const store = await PetStore.open(join(root, 'pet.json'))
  const signal = new AbortController().signal
  try {
    const files = (await readdir(fileURLToPath(new URL('../assets/dsh-pet/', import.meta.url)))).filter(x => x.endsWith('.webm'))
    expect(files).toHaveLength(115)
    const manifest = (id: string) => JSON.stringify({ id, version: '1', actions: files.map(file => ({ name: file.slice(0, -5), file, role: file === '待机呼吸休闲.webm' ? 'idle' : 'action' })) })
    const data = files.map(path => ({ path, dataBase64: 'YQ==' }))
    let v = await store.importAppearance(manifest('old'), data, 0, signal)
    v = await store.confirmAppearance(v.pendingAppearance!.requestId, true, '', signal)
    v = await store.importBuiltinPetAppearance(brandString<PetId>('avenlo-pet'), v.revision, signal)
    const bytes = Buffer.byteLength(JSON.stringify({ domain: 'avenlo-pet', scope: { kind:'global' }, value: { ...v, renderer: { generation:Number.MAX_SAFE_INTEGER,ready:false } } }))
    console.log('complete-pending-budget-bytes', bytes)
    expect(bytes).toBeLessThanOrEqual(16384)
  } finally { await store.close(); await rm(root, { recursive:true,force:true }) }
}, 15_000)
