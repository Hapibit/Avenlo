import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CompanionStore } from '../src/store.ts'

it('commits persona atomically in SQLite and keeps committed state durable when cancelled after commit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-persona-commit-'))
  const path = join(root, 'avenlo-core.sqlite')
  try {
    const store = await CompanionStore.open(path)
    const control = new AbortController()
    await store.updatePersona({ name: '已开始提交的新名称' }, control.signal)
    control.abort(new Error('cancelled after commit'))
    expect(store.persona().name).toBe('已开始提交的新名称')
    const reopened = await CompanionStore.open(path)
    expect(reopened.persona()).toEqual(store.persona())
    reopened.dispose()
    store.dispose()
  } finally {
    closeAllCompanionCoreDbs()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-persona-commit-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  }
})

it('commits physiology atomically in SQLite and retains committed vitals after subsequent cancellation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-vitals-commit-'))
  const path = join(root, 'avenlo-core.sqlite')
  try {
    const store = await CompanionStore.open(path), session = SessionId('commit-vitals-root')
    await store.attachSession(session)
    const before = store.snapshot().vitals
    const control = new AbortController()
    await store.setVitals(session, { event: 'ate' }, control.signal)
    control.abort(new Error('cancelled after commit'))
    expect(store.snapshot().vitals.current.hunger).toBeLessThan(before.current.hunger)
    expect(store.snapshot().vitals.lastSource?.sessionId).toBe(session)
    const reopened = await CompanionStore.open(path)
    expect(reopened.snapshot().vitals.lastSource).toEqual(store.snapshot().vitals.lastSource)
    reopened.dispose()
    store.dispose()
  } finally {
    closeAllCompanionCoreDbs()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-vitals-commit-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  }
})
