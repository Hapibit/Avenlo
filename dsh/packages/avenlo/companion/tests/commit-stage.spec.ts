import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { expect, it, vi } from 'vitest'
import { CompanionStore } from '../src/store.ts'

const gate = vi.hoisted(() => {
  const state: { armed: boolean; entered?: () => void; wait?: Promise<void> } = { armed: false }
  return state
})
vi.mock('@deepseek-ai/dsh-atomic-write', async importOriginal => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-atomic-write')>()
  return { ...actual, async writeFileAtomic(...args: Parameters<typeof actual.writeFileAtomic>) {
    if (gate.armed) { gate.entered?.(); await gate.wait }
    return actual.writeFileAtomic(...args)
  } }
})

it('publishes the committed persona if cancellation arrives after atomic replacement has started', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-persona-commit-'))
  const path = join(root, 'persona.json')
  let release = () => {}
  let operation: Promise<unknown> = Promise.resolve()
  try {
    const store = await CompanionStore.open(path)
    const entered = new Promise<void>(resolve => { gate.entered = resolve })
    gate.wait = new Promise<void>(resolve => { release = resolve })
    gate.armed = true
    const control = new AbortController()
    operation = store.updatePersona({ name: '已开始提交的新名称' }, control.signal)
    await entered
    control.abort(new Error('cancelled during atomic work'))
    release()
    await operation
    expect(store.persona().name).toBe('已开始提交的新名称')
    expect((await CompanionStore.open(path)).persona()).toEqual(store.persona())
  } finally {
    gate.armed = false
    release()
    await operation.catch(() => {})
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-persona-commit-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  }
})
