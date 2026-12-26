import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context, FiberState } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import * as companion from '../src/index.ts'
import { CompanionStore } from '../src/store.ts'
import { readKvSnapshot } from './fixtures/sqlite-test-helpers.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  closeAllCompanionCoreDbs()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

async function fixture(seed = false) {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-global-view-'))
  cleanup.push(async () => {
    closeAllCompanionCoreDbs()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-global-view-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', root)
  const dbPath = join(root, 'avenlo', 'avenlo-core.sqlite')
  if (seed) {
    const store = await CompanionStore.open(dbPath)
    const session = SessionId('previous-root')
    await store.attachSession(session)
    await store.updatePersona({ name: '小鱼', description: '保持当前人设' })
    await store.setMood(session, { label: '振奋', deltas: { energy: 0.4 }, reason: '之前完成任务' })
    await store.setVitals(session, { event: 'stayed_up', delta: { hunger: 0.2 } })
    await store.detachSession(session)
    store.dispose()
  }
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { includeRuntimeContext: false })
  await ctx.plugin(PluginState)
  const provider = await ctx.plugin(companion)
  expect(provider.state).toBe(FiberState.ACTIVE)
  const peerSignal = new AbortController().signal
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloCompanion', method: 'globalCurrent', args: {} },
    service: 'avenloCompanionUi',
    peer: { id: 'global-view-owner' as PeerId, ctx, principal: { kind: 'owner' }, interactions: 'none', signal: peerSignal, dispose: async () => {} },
    signal: peerSignal,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  const remote = ctx.extend({ invocation }).avenloCompanionUi
  expect(remote).toBeDefined()
  const files = () => Promise.resolve(readKvSnapshot(dbPath, ['persona_base', 'mood', 'vitals']))
  return { ctx, provider, remote, files }
}

it('reads the global persona, mood and simulated vitals without an Agent or Session posture', async () => {
  const h = await fixture()
  expect(h.ctx.get('agents')).toBeUndefined()
  const view = h.remote.globalCurrent(new AbortController().signal)
  expect(view.persona).toEqual(h.remote.persona(new AbortController().signal))
  expect(view.current.persona.name).toBe(view.persona.name)
  expect(view.current.mood.simulated).toBe(true)
  const number: unknown = expect.any(Number)
  expect(view.current.vitals).toMatchObject({
    simulated: true, current: { hunger: number, thirst: number, sleepiness: number },
  })
  expect(view.current).not.toHaveProperty('posture')
})

it('settles global reads without rewriting persona, mood, vitals or their event timestamps', async () => {
  const start = 1_800_000_000_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  const h = await fixture(true)
  const before = await h.files()
  const initial = h.remote.globalCurrent(new AbortController().signal)
  clock.mockReturnValue(start + 6 * 3_600_000)
  const settled = h.remote.globalCurrent(new AbortController().signal)
  expect(settled.persona.name).toBe('小鱼')
  expect(settled.current.mood.current.energy).toBeLessThan(initial.current.mood.current.energy)
  expect(settled.current.vitals!.current.hunger).toBeGreaterThan(initial.current.vitals!.current.hunger)
  expect(settled.current.mood.updatedAt).toBe(start)
  expect(settled.current.vitals!.updatedAt).toBe(start)
  expect(settled.current).not.toHaveProperty('posture')
  const expected = structuredClone(settled)
  settled.persona.name = '仅修改返回副本'
  settled.current.vitals!.current.hunger = 0
  expect(h.remote.globalCurrent(new AbortController().signal)).toEqual(expected)
  expect(await h.files()).toEqual(before)
})

it('rejects a canceled global read without changing stored state', async () => {
  const h = await fixture(), before = await h.files()
  const request = new AbortController(), reason = new Error('global view canceled')
  request.abort(reason)
  expect(() => h.remote.globalCurrent(request.signal)).toThrow(reason)
  expect(await h.files()).toEqual(before)
})

it('rejects retained global view handles after the companion plugin is unloaded', async () => {
  const h = await fixture(), before = await h.files()
  await h.provider.dispose()
  expect(() => h.remote.globalCurrent(new AbortController().signal)).toThrow(/avenlo-companion disposed/)
  expect(await h.files()).toEqual(before)
})
