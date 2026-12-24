import { mkdtemp, rm } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { MemoryStore } from '../src/store.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-lock-experiment-'))
  const owner = await MemoryStore.open(directory), other = await MemoryStore.open(directory)
  const source = { sessionId: SessionId('fixture'), seqs: [1], detail: 'synthetic', nature: 'reported' as const }
  const draft = await owner.propose({ category: 'user_fact', text: '合成记忆', source, scope: { kind: 'global' } })
  await owner.completeReview(owner.createReview(draft.id), { approve: [draft.id], reject: [] })
  return {
    directory, owner, other, draft,
    cleanup: async () => {
      owner.close()
      other.close()
      closeRuntimeDb(directory)
      if (!resolve(directory).startsWith(resolve(tmpdir()) + sep + 'avenlo-lock-experiment-')) throw new Error('unsafe cleanup')
      await rm(directory, { recursive: true, force: true })
    },
  }
}

it('serializes cross-instance concurrent writes and forgets atomically in avenlo-core.sqlite WAL mode', async () => {
  const f = await fixture()
  try {
    const view = { sessionId: SessionId('fixture') }
    await Promise.all([
      f.other.forget(f.draft.id),
      f.owner.remember({
        category: 'user_fact',
        text: '并发安全新增记忆',
        source: { sessionId: view.sessionId, seqs: [2], detail: 'synthetic', nature: 'reported' },
        scope: { kind: 'global' },
      }, view),
    ])
    const reopened = await MemoryStore.open(f.directory)
    try {
      expect(reopened.get(f.draft.id)).toBeUndefined()
      expect(reopened.listApproved(view).map(r => r.text)).toContain('并发安全新增记忆')
    } finally {
      reopened.close()
    }
  } finally {
    await f.cleanup()
  }
})

it('aborts a cancelled forget cleanly via AbortSignal without corrupting avenlo-core.sqlite', async () => {
  const f = await fixture()
  try {
    const ctrl = new AbortController()
    ctrl.abort(new Error('cancelled-before-tx'))
    await expect(f.owner.forget(f.draft.id, ctrl.signal)).rejects.toThrow(/cancelled-before-tx/)
    const reopened = await MemoryStore.open(f.directory)
    try {
      expect(reopened.get(f.draft.id)).toBeDefined()
    } finally {
      reopened.close()
    }
  } finally {
    await f.cleanup()
  }
})
