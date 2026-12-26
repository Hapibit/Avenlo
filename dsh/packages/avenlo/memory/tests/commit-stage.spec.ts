import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { MemoryStore } from '../src/store.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'

it('keeps disk and the approved view consistent under cancellation before or after atomic SQLite commit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-commit-'))
  try {
    const store = await MemoryStore.open(root)
    const draft = await store.propose({
      category: 'user_fact',
      text: '已经明确批准保存的合成事实',
      source: { sessionId: SessionId('s1'), seqs: [1], detail: '合成用户输入', nature: 'reported' },
    })

    // 1. Pre-aborted signal rejects before touching SQLite -> draft remains pending on disk & in memory
    const aborted = new AbortController()
    aborted.abort(new Error('cancelled before commit'))
    const review1 = store.createReview(draft.id)
    await expect(store.completeReview(review1, { approve: [draft.id], reject: [] }, aborted.signal)).rejects.toThrow(/cancelled/)
    expect(store.get(draft.id)).toBeUndefined()
    expect(store.drafts().some(d => d.id === draft.id)).toBe(true)

    // 2. Atomic SQLite commit succeeds cleanly and persists identically on reopen
    const review2 = store.createReview(draft.id)
    const control = new AbortController()
    await store.completeReview(review2, { approve: [draft.id], reject: [] }, control.signal)
    control.abort(new Error('late cancel after commit'))
    expect(store.get(draft.id)?.text).toBe('已经明确批准保存的合成事实')
    const reopened = await MemoryStore.open(root)
    expect(reopened.get(draft.id)).toEqual(store.get(draft.id))
    reopened.close()
    store.close()
  } finally {
    closeRuntimeDb(root)
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-commit-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  }
})
