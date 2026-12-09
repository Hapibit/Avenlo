import { mkdtemp, rm } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { MemoryStore } from '../src/store.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-lock-experiment-'))
  const owner = await MemoryStore.open(directory), other = await MemoryStore.open(directory)
  const source = { sessionId: SessionId('fixture'), seqs: [1], detail: 'synthetic', nature: 'reported' as const }
  const draft = await owner.propose({ category: 'user_fact', text: '合成记忆', source, scope: { kind: 'global' } })
  await owner.completeReview(owner.createReview(draft.id), { approve: [draft.id], reject: [] })
  return { directory, owner, other, draft, cleanup: async () => {
    owner.close()
    other.close()
    closeRuntimeDb(directory)
    if (!resolve(directory).startsWith(resolve(tmpdir()) + sep + 'avenlo-lock-experiment-')) throw new Error('unsafe cleanup')
    await rm(directory, { recursive: true, force: true })
  } }
}

it('survives cross-instance lock contention exceeding two seconds thanks to explicit 15s waitMs', async () => {
  const f = await fixture(), entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  const holder = withFileLock(join(f.directory, 'memories.json'), async () => { entered.resolve(undefined); await release.promise })
  try {
    await entered.promise
    const pendingForget = f.other.forget(f.draft.id)
    await new Promise(resolve => setTimeout(resolve, 2300))
    release.resolve(undefined)
    await holder
    await pendingForget
    expect((await MemoryStore.open(f.directory)).get(f.draft.id)).toBeUndefined()
  } finally { release.resolve(undefined); await holder; await f.cleanup() }
}, 10_000)

it('returning on timeout cannot prove an uncooperative callback has stopped before a later revoke', async () => {
  const f = await fixture(), gate = Promise.withResolvers<undefined>(), started = Promise.withResolvers<undefined>()
  let sent = false
  const controller = new AbortController()
  const holder = withFileLock(join(f.directory, 'memories.json'), async () => {
    const underlying = (async () => { started.resolve(undefined); await gate.promise; sent = true })()
    const aborted = new Promise<void>((resolve) => { controller.signal.addEventListener('abort', () =>{  resolve() }, { once: true }) })
    await Promise.race([underlying, aborted])
  })
  try {
    await started.promise; controller.abort(); await holder
    await f.other.forget(f.draft.id)
    expect((await MemoryStore.open(f.directory)).get(f.draft.id)).toBeUndefined()
    gate.resolve(undefined); await Promise.resolve(); await Promise.resolve()
    expect(sent).toBe(true)
  } finally { gate.resolve(undefined); await holder; await f.cleanup() }
})

it('re-entering a memory write from a lock-held callback aborts cleanly via signal without corrupting disk', async () => {
  const f = await fixture()
  try {
    await withFileLock(join(f.directory, 'memories.json'), async () => {
      await expect(f.owner.forget(f.draft.id, AbortSignal.timeout(250))).rejects.toThrow()
    })
    expect((await MemoryStore.open(f.directory)).get(f.draft.id)).toBeDefined()
  } finally { await f.cleanup() }
}, 8000)
