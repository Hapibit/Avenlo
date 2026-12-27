import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import * as companion from '../src/index.ts'
import { quantizeCompanionSnapshotForPluginState } from '../src/index-runtime-helpers.ts'
import { renderExpressionContext } from '../src/context.ts'
import { mergeStyle, playfulnessFromSass, sassFromPlayfulness, styleOf } from '../src/model.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CompanionStore } from '../src/store.ts'
import { readKvSnapshot, seedPersonaKv } from './fixtures/sqlite-test-helpers.ts'
import { createChatRootAgent, executeSingleTool } from './fixtures/test-helpers.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const signal = () => new AbortController().signal

class CapturingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '收到' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function asOwner(ctx: Context) {
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloCompanion', method: 'setSilent', args: {} }, service: 'avenloCompanionUi',
    peer: { id: 'silent-owner-peer' as PeerId, ctx, principal: { kind: 'owner' }, interactions: 'none', signal: signal(), dispose: async () => {} },
    signal: signal(),
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return ctx.extend({ invocation }).avenloCompanionUi
}

it('maps legacy sass levels to 15/50/85 playfulness and derives compatible sass independently of proactivity', () => {
  expect(playfulnessFromSass(0)).toBe(15)
  expect(playfulnessFromSass(1)).toBe(50)
  expect(playfulnessFromSass(2)).toBe(85)
  expect(sassFromPlayfulness(0)).toBe(0)
  expect(sassFromPlayfulness(15)).toBe(0)
  expect(sassFromPlayfulness(32)).toBe(0)
  expect(sassFromPlayfulness(33)).toBe(1)
  expect(sassFromPlayfulness(50)).toBe(1)
  expect(sassFromPlayfulness(66)).toBe(1)
  expect(sassFromPlayfulness(67)).toBe(2)
  expect(sassFromPlayfulness(85)).toBe(2)
  expect(sassFromPlayfulness(100)).toBe(2)

  const initial = styleOf({ sass: 2 })
  expect(initial.playfulness).toBe(85)
  expect(initial.proactivity).toBe(50)
  expect(initial.sass).toBe(2)

  const custom = mergeStyle(initial, { playfulness: 20, proactivity: 90 })
  expect(custom.playfulness).toBe(20)
  expect(custom.sass).toBe(0)
  expect(custom.proactivity).toBe(90)

  const legacyPatch = mergeStyle(custom, { sass: 1 })
  expect(legacyPatch.playfulness).toBe(50)
  expect(legacyPatch.sass).toBe(1)
  expect(legacyPatch.proactivity).toBe(90)
})

it('migrates persona_base without playfulness/proactivity/silent on read and persists new fields', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-sliders-'))
  cleanup.push(async () => {
    closeAllCompanionCoreDbs()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-companion-sliders-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  })
  const path = join(root, 'avenlo-core.sqlite')
  seedPersonaKv(path, {
    name: '定制小鱼', description: '旧存档没有滑条字段', growthEnabled: true,
    style: { length: 'short', sass: 2, cute: 1, action: 0, swearLevel: 'off', swearWords: [], filler: true, selfMock: false, custom: '' },
  })
  const store = await CompanionStore.open(path)
  expect(store.persona()).toMatchObject({
    name: '定制小鱼',
    silent: false,
    style: { sass: 2, playfulness: 85, proactivity: 50 },
  })
  expect(store.snapshot()).toMatchObject({
    silent: false,
    proactivity: 50,
    persona: { style: { sass: 2, playfulness: 85, proactivity: 50 } },
  })

  await store.setSilent(true)
  await store.updatePersona({ style: { playfulness: 10, proactivity: 80 } })
  const reopened = await CompanionStore.open(path)
  expect(reopened.silent()).toBe(true)
  expect(reopened.proactivity()).toBe(80)
  expect(reopened.persona().style).toMatchObject({ playfulness: 10, sass: 0, proactivity: 80 })
  const [rawBase] = readKvSnapshot(path, ['persona_base'])
  const raw = JSON.parse(rawBase!) as { persona: { silent: boolean; style: { proactivity: number } } }
  expect(raw.persona.silent).toBe(true)
  expect(raw.persona.style).toMatchObject({ playfulness: 10, sass: 0, proactivity: 80 })
  reopened.dispose()
  store.dispose()
})

it('exposes silent and proactivity through UI Remote, pluginState, context projection and avenloCompanion service without toxic labels', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-silent-runtime-'))
  cleanup.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-companion-silent-runtime-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', root)
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(PluginState)
  await ctx.plugin(UserQuestions)
  const questions: AskUserQuestionRequest[] = []
  ctx.on('user-questions/request', async (request) => {
    questions.push(request)
    return { answers: request.questions.map(q => ({ id: q.id, selected: ['应用'] })) }
  })
  await ctx.plugin(companion)
  const adapter = new CapturingAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  await mountAgentLoopTestHarness(ctx)
  const agent = await createChatRootAgent(ctx, SessionId('silent-s1'), { provider: 'mock', model: 'mock' })

  const service = ctx.get('avenloCompanion')!
  expect(service.silent()).toBe(false)
  expect(service.proactivity()).toBe(50)
  expect(renderExpressionContext(service.snapshot())).toBe('')

  const owner = asOwner(ctx)
  expect(await owner.setSilent(true, signal())).toEqual({ silent: true })
  expect(service.silent()).toBe(true)
  expect(service.snapshot().silent).toBe(true)
  expect(service.snapshotFor(agent.session.id).silent).toBe(true)

  const toolRes = await executeSingleTool(ctx, {
    name: 'avenlo_companion_profile_set',
    callId: ToolCallId('set-sliders'),
    arguments: { playfulness: 88, proactivity: 25 },
    agent,
    signal: signal(),
  })
  expect(toolRes.isError).toBe(false)
  expect(questions).toHaveLength(1)
  const detail = questions[0]!.questions[0]!.detail ?? ''
  expect(detail).toContain('调皮程度')
  expect(detail).toContain('主动程度')
  expect(detail).not.toMatch(/毒舌|很毒/u)
  expect(service.proactivity()).toBe(25)
  expect(service.snapshot().persona.style).toMatchObject({ playfulness: 88, sass: 2, proactivity: 25 })

  agent.followup(createUserMessage({ content: [{ type: 'text', text: '测试静默上下文投影' }], source: { kind: 'user', rpcId: 'u1' } }))
  await agent.whenIdle()
  const runtime = adapter.requests.at(-1)!.messages.findLast(m => m.role === 'user' && m.source?.kind === 'runtime-context')
  const runtimeText = runtime?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
  expect(runtimeText).toContain('"silent":true')
  expect(runtimeText).toContain('"proactivity":25')
  expect(JSON.stringify(runtime?.source)).toContain('avenlo-companion:expression')
})

it('broadcasts avenlo/panic-silent on panicSilence and skips redundant quantized pluginState writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-panic-quantize-'))
  cleanup.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-companion-panic-quantize-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', root)
  const baseNow = new Date(2026, 10, 12, 10, 0, 0).getTime()
  const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow)
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(PluginState)
  const originalRegister = ctx.pluginState.register.bind(ctx.pluginState)
  let globalWrites = 0
  vi.spyOn(ctx.pluginState, 'register').mockImplementation((domain, options) => {
    const handle = originalRegister(domain, options)
    if (domain === 'avenlo-companion') {
      return {
        ...handle,
        write: (value: Parameters<typeof handle.write>[0]) => {
          globalWrites += 1
          handle.write(value)
        },
      }
    }
    return handle
  })

  await ctx.plugin(companion)
  const adapter = new CapturingAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  await mountAgentLoopTestHarness(ctx)
  const agent = await createChatRootAgent(ctx, SessionId('panic-quantize-root'), { provider: 'mock', model: 'mock' })

  // Turn 1 (dt > 0) settles initial mood reason once; subsequent minor clock drift and passive < 0.02 drift do not re-write pluginState.
  nowSpy.mockReturnValue(baseNow + 1_000)
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'first turn' }], source: { kind: 'user', rpcId: 'pq-1' } }))
  await agent.whenIdle()
  const writesAfterSettle = globalWrites
  nowSpy.mockReturnValue(baseNow + 2_000)
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'second turn' }], source: { kind: 'user', rpcId: 'pq-2' } }))
  await agent.whenIdle()
  nowSpy.mockReturnValue(baseNow + 12 * 60_000)
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'third turn' }], source: { kind: 'user', rpcId: 'pq-3' } }))
  await agent.whenIdle()
  expect(globalWrites).toBe(writesAfterSettle)

  // Exact store.snapshot() keeps unquantized precision while pluginState projection omits continuous raw current floats.
  const moodRes = await executeSingleTool(ctx, {
    name: 'avenlo_companion_mood',
    callId: ToolCallId('mood-unquantized'),
    arguments: { label: '微调', energy_delta: 0.134, warmth_delta: 0.076, reason: '验证量化分桶' },
    agent,
    signal: signal(),
  })
  expect(moodRes.isError).toBe(false)
  const exact = ctx.avenloCompanion.snapshot()
  expect(exact.mood.current.energy).toBeCloseTo(0.634)
  expect(exact.mood.current.warmth).toBeCloseTo(0.376)
  const quantized = quantizeCompanionSnapshotForPluginState(exact)
  expect('current' in quantized.mood).toBe(false)
  expect('updatedAt' in quantized.mood).toBe(false)
  expect('lastSource' in quantized.mood).toBe(false)
  expect(exact.mood.updatedAt).toBeGreaterThan(0)
  expect(exact.mood.lastSource).not.toBeNull()
  expect(quantized.mood.label).toBe('微调')
  expect(quantized.vitals).toBeDefined()
  expect('current' in quantized.vitals!).toBe(false)
  expect('updatedAt' in quantized.vitals!).toBe(false)
  expect('lastSource' in quantized.vitals!).toBe(false)
  expect(exact.vitals!.updatedAt).toBeGreaterThan(0)
  expect(quantized.vitals?.simulated).toBe(true)
  // Changing volatile timestamps or lastSource alone produces byte-identical pluginState JSON (KV-Cache stable).
  const mutatedVolatile = {
    ...exact,
    mood: { ...exact.mood, updatedAt: exact.mood.updatedAt + 60_000, lastSource: { sessionId: SessionId('other-root'), eventNo: 99 } },
    vitals: { ...exact.vitals!, updatedAt: exact.vitals!.updatedAt + 60_000, lastSource: { sessionId: SessionId('other-root'), eventNo: 100 } },
  }
  expect(JSON.stringify(quantizeCompanionSnapshotForPluginState(mutatedVolatile))).toBe(JSON.stringify(quantized))

  // panicSilence persists silent=true, publishes once, and synchronously emits avenlo/panic-silent.
  const emitted: boolean[] = []
  ctx.on('avenlo/panic-silent', (silent) => {
    emitted.push(silent)
  })
  const owner = asOwner(ctx)
  const panicRes = await owner.panicSilence(signal())
  expect(panicRes).toEqual({ silent: true })
  expect(ctx.avenloCompanion.silent()).toBe(true)
  expect(emitted).toEqual([true])
})
