import { ok } from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context, FiberState } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import * as companion from '../src/index.ts'
import { CompanionStore } from '../src/store.ts'
import type { PersonaRecord } from '../src/types.ts'
import { readKvSnapshot } from './fixtures/sqlite-test-helpers.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  closeAllCompanionCoreDbs()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const signal = () => new AbortController().signal
const base = (persona: PersonaRecord) => ({ name: persona.name, description: persona.description, style: persona.style })

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-human-edit-'))
  cleanup.push(async () => {
    closeAllCompanionCoreDbs()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-human-edit-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', root)
  const dbPath = join(root, 'avenlo', 'avenlo-core.sqlite')
  const seed = await CompanionStore.open(dbPath)
  await seed.addGrowth({ text: '表达更简洁', source: '隔离测试的模拟特征' })
  seed.dispose()
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { includeRuntimeContext: false })
  await ctx.plugin(PluginState)
  const provider = await ctx.plugin(companion)
  expect(provider.state).toBe(FiberState.ACTIVE)
  const rawRemote = ctx.get('avenloCompanionUi')!
  expect(rawRemote).toBeDefined()
  const remote = asPrincipal(ctx, { kind: 'owner' }).avenloCompanionUi
  const initial = remote.persona(signal())
  const files = () => Promise.resolve(readKvSnapshot(dbPath, ['persona_base', 'mood', 'vitals']))
  const reopen = async () => {
    const s = await CompanionStore.open(dbPath)
    const p = s.persona()
    s.dispose()
    return p
  }
  return { ctx, provider, remote, rawRemote, initial, id: initial.growth[0]!.id, files, reopen }
}

it('saves the confirmed global persona without an Agent and preserves mood, vitals and growth', async () => {
  const h = await fixture(), before = await h.files()
  expect(h.ctx.get('agents')).toBeUndefined()
  const result = await h.remote.savePersona({ name: '小鱼', description: '一起探索', style: { length: 'short', sass: 2 } }, base(h.initial), signal())
  expect(result.persona).toEqual({ ...h.initial, name: '小鱼', description: '一起探索', style: { ...h.initial.style, length: 'short', sass: 2, playfulness: 85 } })
  expect(h.remote.globalCurrent(signal()).persona).toEqual(result.persona)
  expect(await h.reopen()).toEqual(result.persona)
  expect((await h.files()).slice(1)).toEqual(before.slice(1))
})

it('rejects a stale persona confirmation without changing any of the three files', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
  const h = await fixture()
  await h.remote.savePersona({ name: '新的名字' }, base(h.initial), signal())
  const before = await h.files(), current = h.remote.globalCurrent(signal())
  await expect(h.remote.savePersona({ description: '旧确认不得覆盖' }, base(h.initial), signal())).rejects.toThrow(/已变化|重新确认/)
  expect(await h.files()).toEqual(before)
  expect(h.remote.globalCurrent(signal())).toEqual(current)
})

it('lets the human toggle, add, edit and remove global simulated growth without an Agent', async () => {
  const h = await fixture(), before = await h.files()
  expect(h.ctx.get('agents')).toBeUndefined()
  expect(await h.remote.setGlobalGrowthEnabled(false, signal())).toEqual({ enabled: false })
  const disabled = await h.files()
  await expect(h.remote.addGrowth('更耐心地给提示', signal())).rejects.toThrow(/disabled/)
  expect(await h.files()).toEqual(disabled)
  expect(await h.remote.setGlobalGrowthEnabled(true, signal())).toEqual({ enabled: true })
  const added = await h.remote.addGrowth('更耐心地给提示', signal())
  expect(added.retained).toBe(true)
  expect(added.evicted).toEqual([])
  const row = h.remote.persona(signal()).growth.find(item => item.id === added.id)!
  expect(row.text).toBe('更耐心地给提示')
  expect(row.source).toMatch(/用户界面/)
  await h.remote.editGrowth(added.id, { text: '先解释思路再给提示', weight: 42, pinned: true, enabled: false }, signal())
  const source: unknown = expect.stringMatching(/用户界面/)
  expect(h.remote.persona(signal()).growth.find(item => item.id === added.id)).toMatchObject({
    text: '先解释思路再给提示', weight: 42, pinned: true, enabled: false, source,
  })
  await h.remote.removeGrowth(added.id, signal())
  expect(h.remote.persona(signal()).growth).toEqual(h.initial.growth)
  expect(await h.reopen()).toEqual(h.remote.persona(signal()))
  expect((await h.files()).slice(1)).toEqual(before.slice(1))
})

it.each([
  ['口令是隔离合成示例', /凭据/],
  ['用户今天生病了', /用户事实/],
  ['用户不喜欢咖啡', /用户事实/],
  ['我目前失业', /用户事实/],
] as const)('rejects human growth additions and edits containing retained private facts: %s', async (text, error) => {
  const h = await fixture(), before = await h.files()
  await expect(h.remote.addGrowth(text, signal())).rejects.toThrow(error)
  await expect(h.remote.editGrowth(h.id, { text }, signal())).rejects.toThrow(error)
  expect(await h.files()).toEqual(before)
  expect(await h.reopen()).toEqual(h.initial)
})

type Harness = Awaited<ReturnType<typeof fixture>>

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap { 'companion-ui-test-guest': { readonly kind: 'companion-ui-test-guest' } }
}

function asPrincipal(ctx: Context, principal: Principal) {
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloCompanion', method: 'savePersona', args: {} }, service: 'avenloCompanionUi',
    peer: { id: 'companion-ui-access-test' as PeerId, ctx, principal, interactions: 'none', signal: signal(), dispose: async () => {} },
    signal: signal(),
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return ctx.extend({ invocation })
}

const mutations: [string, (h: Harness, request: AbortSignal) => Promise<object>][] = [
  ['savePersona', (h, request) => h.remote.savePersona({ name: '取消后不保存' }, base(h.initial), request)],
  ['setGlobalGrowthEnabled', (h, request) => h.remote.setGlobalGrowthEnabled(false, request)],
  ['addGrowth', (h, request) => h.remote.addGrowth('取消后不保存', request)],
  ['editGrowth', (h, request) => h.remote.editGrowth(h.id, { text: '取消后不保存' }, request)],
  ['removeGrowth', (h, request) => h.remote.removeGrowth(h.id, request)],
]

it('refuses all five human mutations from a real non-owner invocation without changing any file', async () => {
  const h = await fixture(), before = await h.files()
  const guest = asPrincipal(h.ctx, { kind: 'companion-ui-test-guest' })
  const invocation = guest.invocation
  ok(invocation, 'guest invocation must be bound to the extended Context')
  expect(invocation.peer.principal.kind).toBe('companion-ui-test-guest')
  expect(h.ctx.invocation).toBeUndefined()
  for (const [_name, mutate] of mutations) {
    await expect(mutate({ ...h, remote: guest.avenloCompanionUi }, signal())).rejects.toThrow(/owner|拥有者/)
    expect(await h.files()).toEqual(before)
  }
  // Read & agent-scoped endpoints must also reject non-owner remote invocations
  const guestUi = guest.avenloCompanionUi
  const dummyAgent = { id: 'agent-guest', session: { id: 'session-guest' } } as never
  expect(() => guestUi.persona(signal())).toThrow(/owner|拥有者/)
  expect(() => guestUi.globalCurrent(signal())).toThrow(/owner|拥有者/)
  expect(() => guestUi.current(dummyAgent, signal())).toThrow(/owner|拥有者/)
  await expect(guestUi.setGrowthEnabled(dummyAgent, false, signal())).rejects.toThrow(/owner|拥有者/)
  expect(await h.files()).toEqual(before)
})

it('permits all five human mutations from the official owner invocation without an Agent', async () => {
  const h = await fixture(), before = await h.files()
  const ownerContext = asPrincipal(h.ctx, { kind: 'owner' }), owner = ownerContext.avenloCompanionUi
  const invocation = ownerContext.invocation
  ok(invocation, 'owner invocation must be bound to the extended Context')
  expect(invocation.peer.principal.kind).toBe('owner')
  expect(h.ctx.get('agents')).toBeUndefined()
  expect((await owner.savePersona({ name: '用户确认的名字' }, base(h.initial), signal())).persona.name).toBe('用户确认的名字')
  expect(await owner.setGlobalGrowthEnabled(true, signal())).toEqual({ enabled: true })
  const added = await owner.addGrowth('更耐心地给提示', signal())
  expect(added.retained).toBe(true)
  expect((await owner.editGrowth(added.id, { text: '先说明思路' }, signal())).persona.growth.find(row => row.id === added.id)?.text).toBe('先说明思路')
  expect((await owner.removeGrowth(added.id, signal())).persona.growth).toEqual(h.initial.growth)
  expect((await h.files()).slice(1)).toEqual(before.slice(1))
})

it('refuses all five UI mutations without an official invocation and leaves every file unchanged', async () => {
  const h = await fixture(), before = await h.files()
  expect(h.ctx.invocation).toBeUndefined()
  for (const [_name, mutate] of mutations) {
    await expect(mutate({ ...h, remote: h.rawRemote }, signal())).rejects.toThrow(/owner|拥有者/)
    expect(await h.files()).toEqual(before)
  }
})

it.each(mutations)('rejects canceled human %s before any file changes', async (_name, mutate) => {
  const h = await fixture(), before = await h.files()
  const request = new AbortController(), reason = new Error('human edit canceled')
  request.abort(reason)
  await expect(async () => mutate(h, request.signal)).rejects.toThrow(reason)
  expect(await h.files()).toEqual(before)
})

it.each(mutations)('rejects retained human %s handles after companion unload', async (_name, mutate) => {
  const h = await fixture(), before = await h.files()
  await h.provider.dispose()
  await expect(async () => mutate(h, signal())).rejects.toThrow(/avenlo-companion disposed/)
  expect(await h.files()).toEqual(before)
})
