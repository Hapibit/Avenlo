import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { BODY_SOOTHE_INTIMACY_COOLDOWN_MS } from '../src/body-action-transition.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import * as companion from '../src/index.ts'
import { quantizeCompanionSnapshotForPluginState } from '../src/index-runtime-helpers.ts'
import { readKvSnapshot } from './fixtures/sqlite-test-helpers.ts'
import { createChatRootAgent, executeSingleTool } from './fixtures/test-helpers.ts'
import type { CompanionSnapshot } from '../src/types.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  closeAllCompanionCoreDbs()
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  closeAllCompanionCoreDbs()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})
class Adapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '完整完成本次任务。' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-vitals-loop-'))
  cleanup.push(async () => { if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-vitals-loop-')) throw new Error('unexpected cleanup path'); await rm(root, { recursive: true, force: true }) })
  vi.stubEnv('DSH_HOME', root)
  const ctx = new Context(); cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(PluginState)
  const provider = await ctx.plugin(companion)
  const adapter = new Adapter(); ctx.llm.registerAdapter(['mock'], adapter)
  await mountAgentLoopTestHarness(ctx)
  const a = await createChatRootAgent(ctx, SessionId('body-root-a'), { provider: 'mock', model: 'mock' })
  const b = await createChatRootAgent(ctx, SessionId('body-root-b'), { provider: 'mock', model: 'mock' })
  let serial = 0
  const call = (args: object, agent = a, name = 'avenlo_companion_vitals') => executeSingleTool(ctx, { name, arguments: args, agent, callId: ToolCallId(`vitals-${++serial}`), signal: new AbortController().signal })
  const send = async (agent: Agent, text: string) => {
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
  }
  const peerSignal = new AbortController().signal
  const ownerInvocation: RemoteInvocation = {
    request: { namespace: 'avenloCompanion', method: 'current', args: {} },
    service: 'avenloCompanionUi',
    peer: { id: 'vitals-runtime-owner' as PeerId, ctx, principal: { kind: 'owner' }, interactions: 'none', signal: peerSignal, dispose: async () => {} },
    signal: peerSignal,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  const ownerUi = ctx.extend({ invocation: ownerInvocation }).avenloCompanionUi
  const current = (agent = a) => ownerUi.current(agent, new AbortController().signal).current
  const files = () => Promise.resolve(readKvSnapshot(join(root, 'avenlo', 'avenlo-core.sqlite'), ['persona_base', 'mood', 'vitals']))
  return { root, ctx, provider, adapter, a, b, call, send, current, files }
}
function projected(request: GenerateOptions): CompanionSnapshot {
  const runtime = request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context')
  const text = runtime?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
  const projection = /<current_plugin_state>\n([\s\S]*?)\n<\/current_plugin_state>/u.exec(text)![1]!
  const plane = JSON.parse(projection) as { domain: string; value: CompanionSnapshot }[]
  return plane.find(row => row.domain === 'avenlo-companion')!.value
}

it('records explicit Pet actions in the same simulated body and mood used by both roots', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 10, 12, 10).getTime())
  const h = await fixture()
  const signal = new AbortController().signal
  const service = h.ctx.avenloCompanion
  const sessionId = h.a.session.id
  const before = service.snapshot()
  await expect(service.recordPetInteraction(sessionId, 'sleep', signal)).resolves.toBe(true)
  expect(service.snapshot().vitals?.current.sleepiness).toBeLessThan(before.vitals!.current.sleepiness)
  await expect(service.recordPetInteraction(sessionId, 'feed', signal)).resolves.toBe(true)
  expect(service.snapshot().vitals?.current.hunger).toBeLessThan(before.vitals!.current.hunger)
  await expect(service.recordPetInteraction(sessionId, 'wake', signal)).resolves.toBe(true)
  expect(service.snapshot().mood.label).toBe('清醒')
  expect(h.current(h.b).vitals).toEqual(service.snapshot().vitals)
  expect(service.snapshot().vitals?.lastSource).toMatchObject({ sessionId })
  expect(service.snapshot().mood.lastSource).toMatchObject({ sessionId })
})

it('rechecks the owner switches before recording a queued Pet action', async () => {
  const h = await fixture()
  const signal = new AbortController().signal
  const service = h.ctx.avenloCompanion
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloCompanion', method: 'applyLife', args: {} }, service: 'avenloCompanionUi',
    peer: {
      id: 'companion-pet-settings-owner' as PeerId, ctx: h.ctx, principal: { kind: 'owner' },
      interactions: 'none', signal, dispose: async () => {},
    },
    signal,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  const remote = h.ctx.extend({ invocation }).avenloCompanionUi
  const before = await h.files()
  const [, wakeBlocked] = await Promise.all([
    remote.applyLife({ kind: 'settings', settings: { moodEnabled: false } }, signal),
    Promise.resolve().then(() => service.recordPetInteraction(h.a.session.id, 'wake', signal)),
  ])
  expect(wakeBlocked).toBe(false)
  expect(await h.files()).toEqual(before)

  // Vitals pet interactions (feed / drink / sleep) must remain active even when moodEnabled is false
  const beforeFeed = service.snapshot().vitals!.current
  await expect(service.recordPetInteraction(h.a.session.id, 'feed', signal)).resolves.toBe(true)
  expect(service.snapshot().vitals!.current.hunger).toBeLessThan(beforeFeed.hunger)
  const beforeDrink = service.snapshot().vitals!.current
  await expect(service.recordPetInteraction(null, 'drink', signal)).resolves.toBe(true)
  expect(service.snapshot().vitals!.current.thirst).toBeLessThan(beforeDrink.thirst)
  const beforeSleep = service.snapshot().vitals!.current
  await expect(service.recordPetInteraction(null, 'sleep', signal)).resolves.toBe(true)
  expect(service.snapshot().vitals!.current.sleepiness).toBeLessThanOrEqual(beforeSleep.sleepiness)
  await expect(service.recordPetInteraction(null, 'feed', signal)).resolves.toBe(true)

  await remote.applyLife({ kind: 'settings', settings: { moodEnabled: true } }, signal)
  const [, wakeApplied] = await Promise.all([
    remote.updateBody({ enabled: false }, signal),
    Promise.resolve().then(() => service.recordPetInteraction(h.a.session.id, 'wake', signal)),
  ])
  expect(wakeApplied).toBe(true)
  expect(service.snapshot().mood.label).toBe('清醒')
  await expect(remote.actBody('comfort', '2026-11-12', signal)).rejects.toThrow()
})

it('denies explicit Pet actions from a child or absent Session and honors cancellation', async () => {
  const h = await fixture()
  const service = h.ctx.avenloCompanion
  const signal = new AbortController().signal
  const child = await h.ctx.agents.create({
    sessionId: SessionId('body-pet-child'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { origin: 'subagent', parentSession: h.a.session.id },
  })
  const standardRoot = await h.ctx.agents.create({
    sessionId: SessionId('body-pet-standard-root'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { agentPreset: 'standard' },
  })
  const before = await h.files()
  try {
    await expect(service.recordPetInteraction(child.agent.session.id, 'feed', signal)).resolves.toBe(false)
    await expect(service.recordPetInteraction(SessionId('missing-pet-session'), 'feed', signal)).resolves.toBe(false)
    const control = new AbortController()
    control.abort(new Error('cancelled Pet action'))
    await expect(service.recordPetInteraction(h.a.session.id, 'feed', control.signal)).rejects.toThrow('cancelled Pet action')
    expect(await h.files()).toEqual(before)
    // Live standard (unattached) root session must still commit desktop pet feed/drink/sleep cleanly
    const beforeHunger = service.snapshot().vitals!.current.hunger
    await expect(service.recordPetInteraction(standardRoot.agent.session.id, 'feed', signal)).resolves.toBe(true)
    expect(service.snapshot().vitals!.current.hunger).toBeLessThan(beforeHunger)
  } finally {
    await standardRoot.dispose()
    await child.dispose()
  }
})

it.each(['ate', 'drank', 'slept'] as const)('executes root %s and projects the same settled global body to both roots', async (event) => {
  const now = new Date(2026, 10, 12, 10).getTime(); vi.spyOn(Date, 'now').mockReturnValue(now)
  const h = await fixture()
  for (let count = 0; count < 2; count++) expect((await h.call({ event: 'stayed_up', delta: { hunger: 0.25, thirst: 0.25, sleepiness: 0.25 } })).isError).toBe(false)
  const before = h.current().vitals!, saved = await h.files()
  expect((await h.call({ event })).isError).toBe(false)
  const value = h.current().vitals!
  expect(value.simulated).toBe(true)
  const axis = event === 'ate' ? 'hunger' : event === 'drank' ? 'thirst' : 'sleepiness'
  expect(value.current[axis]).toBeCloseTo(before.current[axis] + (event === 'ate' ? -0.22 : event === 'drank' ? -0.55 : -0.35))
  const after = await h.files()
  expect(after[0]).toBe(saved[0]); expect(after[1]).toBe(saved[1]); expect(after[2]).not.toBe(saved[2])
  expect(h.current(h.b).vitals).toEqual(value)
  expect(h.ctx.tools.get('avenlo_companion_get', h.a)).toBeDefined()
  expect((await h.call({}, h.a, 'avenlo_companion_get')).isError).toBe(false)
  await h.send(h.a, '普通任务')
  const expectedProjectedVitals = quantizeCompanionSnapshotForPluginState(h.current()).vitals!
  const projectedA = projected(h.adapter.requests.at(-1)!).vitals!
  expect(projectedA).toMatchObject({
    label: expectedProjectedVitals.label,
    hints: expectedProjectedVitals.hints,
    simulated: true,
  })
  expect('current' in projectedA).toBe(false)
  await h.send(h.b, '另一会话任务')
  expect(projected(h.adapter.requests.at(-1)!).vitals).toEqual(projectedA)
  expect(JSON.stringify(h.adapter.requests.at(-1)!.messages.filter(message => message.role === 'system'))).not.toContain('vitals')
})

it('rejects out-of-bound and unknown physiological delta fields through the real executor', async () => {
  const h = await fixture(), before = await h.files()
  for (const delta of [{ hunger: 0.25001 }, { thirst: -0.25001 }, { energy: 0.1 }]) {
    expect((await h.call({ event: 'ate', delta })).isError).toBe(true)
  }
  expect(await h.files()).toEqual(before)
})

it('denies child physiology writes and hides rootsOnly companion global state from subagents', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 10, 12, 10).getTime())
  const h = await fixture()
  expect((await h.call({ event: 'stayed_up', delta: { hunger: 0.2 } })).isError).toBe(false)
  const before = await h.files(), current = h.current()
  const child = await h.ctx.agents.create({ sessionId: SessionId('body-readonly-child'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { origin: 'subagent', parentSession: h.a.session.id } })
  try {
    expect((await h.call({ event: 'ate' }, child.agent)).isError).toBe(true)
    expect(await h.files()).toEqual(before); expect(h.current()).toEqual(current)
    await h.send(child.agent, '读取获准的状态')
    const subRuntime = h.adapter.requests.at(-1)?.messages.findLast(
      message => message.role === 'user' && message.source?.kind === 'runtime-context',
    )
    const subText = subRuntime?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
    expect(subText).not.toContain('avenlo-companion')
    await h.send(h.a, '根会话读取生理状态')
    expect(projected(h.adapter.requests.at(-1)!).vitals).toEqual(
      quantizeCompanionSnapshotForPluginState(current).vitals,
    )
  } finally { await child.dispose() }
})

it('does not convert user words or health facts into body events and still completes when hungry and sleepy', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 10, 12, 10).getTime())
  const h = await fixture()
  for (let count = 0; count < 3; count++) expect((await h.call({ event: 'stayed_up', delta: { hunger: 0.25, thirst: 0.25, sleepiness: 0.25 } })).isError).toBe(false)
  expect(h.current().vitals!.current.hunger).toBe(1); expect(h.current().vitals!.current.sleepiness).toBe(1)
  const before = await h.files()
  for (const text of ['我去吃饭了', '喝杯茶', '困了', '我喜欢绿茶', '我有糖尿病']) await h.send(h.a, text)
  expect(await h.files()).toEqual(before)
  expect((await h.call({ event: '我有糖尿病' })).isError).toBe(true)
  expect((await h.call({ event: 'ate', health: '我有糖尿病' })).isError).toBe(true)
  expect(await h.files()).toEqual(before)
  await h.provider.dispose()
  expect(h.a.ctx.tools.get('avenlo_companion_vitals', h.a)).toBeUndefined()
  await h.send(h.a, '卸载后普通任务')
  const runtime = JSON.stringify(h.adapter.requests.at(-1)!.messages.findLast(message => message.source?.kind === 'runtime-context'))
  expect(runtime).not.toContain('avenlo-companion')
})

it('unblocks feed and soothe when body cycle is disabled while guarding soothe intimacy spam', async () => {
  let now = new Date(2026, 10, 12, 10, 0, 0).getTime()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const h = await fixture()
  const signal = new AbortController().signal
  const service = h.ctx.avenloCompanion
  const remote = h.ctx.extend({
    invocation: {
      request: { namespace: 'avenloCompanion', method: 'updateBody', args: {} },
      service: 'avenloCompanionUi',
      peer: { id: 'owner-body-soothe' as PeerId, ctx: h.ctx, principal: { kind: 'owner' }, interactions: 'none', signal, dispose: async () => {} },
      signal,
      uplink: <In>(): AsyncIterable<In> => ({
        [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
      }),
    } satisfies RemoteInvocation,
  }).avenloCompanionUi

  // 1. Disabling body simulation unblocks feed & soothe while still preventing body actions
  await remote.updateBody({ enabled: false }, signal)
  const beforeHunger = service.snapshot().vitals!.current.hunger
  await expect(service.recordPetInteraction(h.a.session.id, 'feed', signal)).resolves.toBe(true)
  expect(service.snapshot().vitals?.current.hunger).toBeLessThan(beforeHunger)
  await expect(service.recordPetInteraction(h.a.session.id, 'soothe', signal)).resolves.toBe(true)
  expect(service.snapshot().mood.label).toBe('被安抚好多了')
  expect(remote.bodyOverview('2026-11', '2026-11-12', signal).config.intimacy).toBe(0)

  // 2. Re-enabling body simulation applies soothe intimacy cooldown guard (60s)
  await remote.updateBody({ enabled: true }, signal)
  const beforeIntimacy = remote.bodyOverview('2026-11', '2026-11-12', signal).config.intimacy
  await expect(service.recordPetInteraction(h.a.session.id, 'soothe', signal)).resolves.toBe(true)
  const afterFirstSoothe = remote.bodyOverview('2026-11', '2026-11-12', signal).config.intimacy
  expect(afterFirstSoothe).toBeGreaterThan(beforeIntimacy)

  now += 5_000
  await expect(service.recordPetInteraction(h.a.session.id, 'soothe', signal)).resolves.toBe(true)
  expect(remote.bodyOverview('2026-11', '2026-11-12', signal).config.intimacy).toBe(afterFirstSoothe)

  now += BODY_SOOTHE_INTIMACY_COOLDOWN_MS
  await expect(service.recordPetInteraction(h.a.session.id, 'soothe', signal)).resolves.toBe(true)
  const afterCooldownSoothe = remote.bodyOverview('2026-11', '2026-11-12', signal).config.intimacy
  expect(afterCooldownSoothe).toBeGreaterThan(afterFirstSoothe)

  // 3. Annoyance actions (poke/tail-slap/sulking) must NOT poison soothe intimacy cooldown
  now += BODY_SOOTHE_INTIMACY_COOLDOWN_MS + 1_000
  await expect(service.recordPetInteraction(h.a.session.id, 'poke', signal)).resolves.toBe(true)
  await remote.actBody('calm', '2026-11-12', signal)
  await remote.actBody('calm', '2026-11-12', signal)
  now += 5_000
  await expect(service.recordPetInteraction(h.a.session.id, 'soothe', signal)).resolves.toBe(true)
  expect(remote.bodyOverview('2026-11', '2026-11-12', signal).config.intimacy).toBeGreaterThan(afterCooldownSoothe)
})
