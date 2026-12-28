import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { MemoryStore } from '../src/store.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { createScopedMemoryRead } from '../src/scoped-read.ts'
import { readCoreMemoryDoc } from './core-sqlite-test-helpers.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-scoped-read-'))
  cleanups.push(async () => { closeRuntimeDb(directory); if (!resolve(directory).startsWith(resolve(tmpdir()) + sep + 'avenlo-scoped-read-')) throw new Error('unsafe cleanup'); await rm(directory, { recursive: true, force: true }) })
  const ctx = new Context(); cleanups.push(() => ctx.fiber.dispose())
  const first = { id: SessionId('first'), session: { id: SessionId('first') } } as Agent
  const second = { id: SessionId('second'), session: { id: SessionId('second') } } as Agent
  const child = { id: SessionId('child'), session: { id: SessionId('child') } } as Agent
  let roots = [first, second]
  ctx.provide('agents', { get: (id: string) => [first, second, child].find(agent => agent.id === id), roots: () => roots } as never)
  const store = await MemoryStore.open(directory)
  const source = { sessionId: SessionId('first'), seqs: [1], detail: 'synthetic', nature: 'reported' as const }
  const add = async (text: string, scope: { kind: 'global' } | { kind: 'session'; sessionId: ReturnType<typeof SessionId> }) => {
    const draft = await store.propose({ category: 'user_fact', text, source, scope }, undefined, { sessionId: SessionId('first') })
    await store.completeReview(store.createReview(draft.id, { sessionId: SessionId('first') }), { approve: [draft.id], reject: [] })
    return draft.id
  }
  return { directory, ctx, store, first, second, child, add, setRoots: (next: Agent[]) => { roots = next } }
}

it('registers the scoped service with the memory owner fiber and revokes it on disposal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-scoped-registration-'))
  const { vi } = await import('vitest')
  const { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } = await import('@deepseek-ai/dsh-agent-loop-testkit')
  const memory = await import('../src/index.ts')
  vi.stubEnv('DSH_HOME', root)
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    const fiber = await ctx.plugin(memory)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('registration-fixture'), { provider: 'mock', model: 'mock' })
    const reader = ctx.get('avenloMemoryRead')
    expect(reader).toBeDefined()
    expect(() => reader!.search(agent, 'synthetic', new AbortController().signal)).toThrow(/freshness/u)
    expect(reader!.search(agent, '', new AbortController().signal)).toEqual([])
    await fiber.dispose()
    expect(ctx.get('avenloMemoryRead')).toBeUndefined()
    expect(() => reader!.search(agent, 'synthetic', new AbortController().signal)).toThrow()
  } finally {
    await ctx.fiber.dispose(); vi.unstubAllEnvs()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-scoped-registration-')) throw new Error('unsafe cleanup')
    await rm(root, { recursive: true, force: true })
  }
})

it('fails closed instead of sending stale memories after another owner revokes them', async () => {
  const f = await fixture()
  const id = await f.add('合成的异步授权事实', { kind: 'global' })
  const other = await MemoryStore.open(f.directory)
  await other.forget(id)
  expect(f.store.get(id)).toBeDefined()
  const reader = createScopedMemoryRead(f.ctx, f.store, new AbortController().signal)
  expect(() => reader.search(f.first, '异步', new AbortController().signal)).toThrow(/freshness|跨进程/u)
  expect(() => reader.validate(f.first, [{ id, category: 'user_fact', text: '合成的异步授权事实' }], new AbortController().signal)).toThrow(/freshness|跨进程/u)
})

it('rejects nonempty results, unauthorized roots and cancellation without writes', async () => {
  const f = await fixture()
  const id = await f.add('合成的异步事实', { kind: 'global' })
  const lifetime = new AbortController(), reader = createScopedMemoryRead(f.ctx, f.store, lifetime.signal)
  const signal = new AbortController().signal
  const before = readCoreMemoryDoc(f.directory).memories
  expect(() => reader.search(f.first, '异步', signal)).toThrow(/freshness/u)
  expect(() => reader.validate(f.first, [{ id, category: 'user_fact', text: '合成的异步事实' }], signal)).toThrow(/freshness/u)
  expect(reader.search(f.first, '', signal)).toEqual([])
  expect(reader.validate(f.first, [], signal)).toBe(true)
  expect(() => reader.search(f.child, '异步', signal)).toThrow(/root/u)
  const aborted = new AbortController(); aborted.abort()
  expect(() => reader.search(f.first, '异步', aborted.signal)).toThrow()
  f.setRoots([f.second]); expect(() => reader.search(f.first, '异步', signal)).toThrow(/root/u)
  lifetime.abort(); expect(() => reader.search(f.second, '异步', signal)).toThrow()
  expect(readCoreMemoryDoc(f.directory).memories).toEqual(before)
})
