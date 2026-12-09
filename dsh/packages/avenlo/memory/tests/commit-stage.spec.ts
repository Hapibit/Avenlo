import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { MemoryStore } from '../src/store.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'

const gate = vi.hoisted(() => {
  const state: { armed: boolean; entered?: () => void; wait?: Promise<void> } = { armed: false }
  return state
})
vi.mock('@deepseek-ai/dsh-atomic-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-atomic-write')>()
  return { ...actual, async writeFileAtomic(...args: Parameters<typeof actual.writeFileAtomic>) {
    if (gate.armed) { gate.entered?.(); await gate.wait }
    return actual.writeFileAtomic(...args)
  } }
})

it('keeps disk and the approved view consistent when cancellation arrives after atomic commit work starts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-commit-'))
  let release = () => {}
  let operation: Promise<unknown> = Promise.resolve()
  try {
    const store = await MemoryStore.open(root)
    const draft = await store.propose({ category: 'user_fact', text: '已经明确批准保存的合成事实', source: { sessionId: SessionId('s1'), seqs: [1], detail: '合成用户输入', nature: 'reported' } })
    const review = store.createReview(draft.id)
    const entered = new Promise<void>((resolve) => { gate.entered = resolve })
    gate.wait = new Promise<void>((resolve) => { release = resolve })
    gate.armed = true
    const control = new AbortController()
    operation = store.completeReview(review, { approve: [draft.id], reject: [] }, control.signal)
    await entered
    control.abort(new Error('cancelled after atomic operation began'))
    release()
    await operation
    expect(store.get(draft.id)?.text).toBe('已经明确批准保存的合成事实')
    expect((await MemoryStore.open(root)).get(draft.id)).toEqual(store.get(draft.id))
  } finally {
    gate.armed = false
    release()
    await operation.catch(() => {})
    closeRuntimeDb(root)
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-commit-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  }
})
