import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import * as companion from '../src/index.ts'
import { createChatRootAgent } from './fixtures/test-helpers.ts'
import { HomeBodyStore } from '../src/body-store.ts'
import { bucketTutoringMinutes, renderTutoringAffectDynamicContext } from '../src/context.ts'
import { CompanionStore, LEARNING_HIGHLIGHTS_DEBOUNCE_MS, RECENT_PET_MOMENT_TTL_MS } from '../src/store.ts'
import { readKvSnapshot, writeRawKv } from './fixtures/sqlite-test-helpers.ts'

class ScriptedDiaryAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  decide: ((request: GenerateOptions, stepIndex: number) => { name: string; arguments: object }[] | undefined) | undefined
  replyText: ((request: GenerateOptions, stepIndex: number) => string | undefined) | undefined

  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    const index = this.requests.length
    this.requests.push(request)
    const toolCalls = this.decide?.(request, index)
    if (toolCalls !== undefined && toolCalls.length > 0) {
      for (const [callIdx, call] of toolCalls.entries()) {
        yield { type: 'block-start', index: callIdx, blockType: 'tool-call' }
        yield {
          type: 'block-end',
          index: callIdx,
          block: {
            type: 'tool-call',
            id: ToolCallId(`living-call-${index}-${callIdx}`),
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          },
        }
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = this.replyText?.(request, index) ?? '已完成陪伴响应'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function runtimeContextText(request: GenerateOptions): string {
  const runtime = request.messages.findLast(
    msg => msg.role === 'user' && msg.source?.kind === 'runtime-context',
  )
  return runtime?.content.map(part => (part.type === 'text' ? part.text : '')).join('') ?? ''
}

function systemPromptText(request: GenerateOptions): string {
  const systemMessages = request.messages
    .filter(msg => msg.role === 'system')
    .map(msg => msg.content.map(part => (part.type === 'text' ? part.text : '')).join(''))
  return [request.system ?? '', ...systemMessages].filter(text => text.length > 0).join('\n')
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  closeAllCompanionCoreDbs()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-living-companion-'))
  cleanups.push(async () => {
    closeAllCompanionCoreDbs()
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-living-companion-')) {
      throw new Error('unexpected temp dir')
    }
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

describe('avenlo-companion living companion extensions', () => {
  it('applies gentle mood boost on petting with a 30s per-store cooldown without touching persona or growth', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-24T12:00:00Z'))
    const dir = await makeTempDir()
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    const signal = new AbortController().signal
    const sessionId = SessionId('petting-root')
    await store.attachSession(sessionId)

    const before = store.snapshot()
    const first = await store.recordPetInteraction(sessionId, 'petting', () => true, signal)
    expect(first).toBe(true)

    const afterFirst = store.snapshot()
    expect(afterFirst.mood.label).toBe('被摸摸很开心')
    expect(afterFirst.mood.reason).toBe('用户轻点抚摸桌宠')
    expect(afterFirst.mood.current.warmth).toBeCloseTo(before.mood.current.warmth + 0.06, 5)
    expect(afterFirst.mood.current.calm).toBeCloseTo(before.mood.current.calm + 0.04, 5)
    expect(afterFirst.persona).toEqual(before.persona)
    expect(afterFirst.growth).toEqual(before.growth)

    // Within 30s cooldown -> rejected without mutating mood
    vi.advanceTimersByTime(15_000)
    const duringCooldown = await store.recordPetInteraction(sessionId, 'petting', () => true, signal)
    expect(duringCooldown).toBe(false)

    // After 30s cooldown -> accepted again, including sessionless owner petting (session = null)
    vi.advanceTimersByTime(15_001)
    const afterCooldown = await store.recordPetInteraction(null, 'petting', () => true, signal)
    expect(afterCooldown).toBe(true)
    expect(store.snapshot().mood.lastSource).toBeNull()

    // When moodEnabled is false -> petting returns false without mutating mood
    const baseSettings = store.lifeOverview('2026-11-24').settings
    await store.applyLife(
      { kind: 'settings', settings: { ...baseSettings, moodEnabled: false } },
      { human: true, sessionId: SessionId('owner-ui') },
      signal,
    )
    vi.advanceTimersByTime(30_001)
    const snapshotDisabled = store.snapshot()
    const whenDisabled = await store.recordPetInteraction(sessionId, 'petting', () => true, signal)
    expect(whenDisabled).toBe(false)
    expect(store.snapshot().mood.current).toEqual(snapshotDisabled.mood.current)
  })

  it('registers root-only tutoring-affect context at order 238 with zero quiz/grading tone and emits companion-life-generated silently', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    const fixedNow = new Date(2026, 10, 13, 23, 0, 0).getTime()
    vi.setSystemTime(fixedNow)
    const dir = await makeTempDir()
    vi.stubEnv('DSH_HOME', dir)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)

    const createdCalls: string[] = []
    const provideFn: unknown = Reflect.get(ctx, 'provide')
    if (typeof provideFn === 'function') {
      Reflect.apply(provideFn, ctx, ['schedule', {
        create: async (sid: SessionId, req: { title: string; prompt: string }) => {
          createdCalls.push(req.title)
          return {
            id: 'sched-living-1',
            sessionId: sid,
            kind: 'daily',
            title: req.title,
            prompt: req.prompt,
            scheduledAt: '2026-11-13T15:00:00.000Z',
            status: 'active',
            time: '23:00',
            timeZone: 'Asia/Shanghai',
          }
        },
        list: async () => [],
        catalog: async () => [],
        delete: async (req: { id: string }) => ({ id: req.id, deleted: true }),
      }])
    }

    const adapter = new ScriptedDiaryAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await mountAgentLoopTestHarness(ctx)

    const rootId = SessionId('tutor-root')
    const rootHandle = await ctx.agents.create({
      sessionId: rootId,
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { agentPreset: 'study-scaffold' },
    })
    cleanups.push(() => rootHandle.dispose())
    const rootAgent = rootHandle.agent
    const subId = SessionId('tutor-sub')
    const subHandle = await ctx.agents.create({
      sessionId: subId,
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { origin: 'subagent', parentSession: rootAgent.session.id },
    })
    cleanups.push(() => subHandle.dispose())
    const subAgent = subHandle.agent

    const generatedEvents: { sessionId: string; kind: 'diary' | 'dayplan' }[] = []
    ctx.on('avenlo/companion-life-generated', (info) => {
      generatedEvents.push(info)
    })

    await ctx.plugin(companion)
    expect(createdCalls).toEqual([])

    // 1. Root agent receives tutoring-affect before expression; subagent does NOT receive tutoring-affect
    rootAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '聊聊递归' }] }))
    await rootAgent.whenIdle()
    const rootRequest = adapter.requests[0]
    expect(rootRequest).toBeDefined()
    if (!rootRequest) return
    const rootSystem = systemPromptText(rootRequest)
    expect(rootSystem).toContain('<companion_tutoring_guide>')
    expect(rootSystem).toContain('默认不主动出题、测验、打分或考核；仅在用户明确要求练习或自测时配合')
    expect(rootSystem).toContain('avenlo_companion_posture')
    expect(rootSystem).toContain('recentPetMoment')
    const rootContext = runtimeContextText(rootRequest)
    expect(rootContext).toContain('<companion_tutoring_affect>')
    expect(rootContext).toContain('温柔脚手架')

    subAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '子任务分析' }] }))
    await subAgent.whenIdle()
    const subRequest = adapter.requests[1]
    expect(subRequest).toBeDefined()
    if (!subRequest) return
    expect(systemPromptText(subRequest)).not.toContain('<companion_tutoring_guide>')
    expect(runtimeContextText(subRequest)).not.toContain('<companion_tutoring_affect>')

    // 2. Background silent scheduler fires without posting to chat and emits 'avenlo/companion-life-generated'
    const principal: Principal = { kind: 'owner' }
    const sig = new AbortController().signal
    const invocation: RemoteInvocation = {
      request: { namespace: 'avenloCompanion', method: 'configureAutoSchedule', args: {} },
      service: 'avenloCompanionUi',
      peer: {
        id: 'living-owner-peer' as PeerId,
        ctx,
        principal,
        interactions: 'none',
        signal: sig,
        dispose: async () => {},
      },
      signal: sig,
      uplink: <In>(): AsyncIterable<In> => ({
        [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
      }),
    }
    const owner = ctx.extend({ invocation }).avenloCompanionUi

    adapter.replyText = (request) => {
      const promptText = request.messages.flatMap(m => m.content).map(p => (p.type === 'text' ? p.text : '')).join('\n')
      if (promptText.includes('模拟作息演化')) {
        return JSON.stringify({ wakeHour: 9, sleepHour: 1, note: '静默作息', blocks: [{ start: 9, end: 12, text: '早读' }] })
      }
      if (promptText.includes('模拟日程')) {
        return JSON.stringify({
          title: '明日陪伴计划',
          mood: '平和',
          dayType: '工作日',
          hint: '静默规划',
          items: [{ start: '09:00', end: '24:00', activity: '伴读与工作', location: '虚拟书桌', detail: '一起探索', with: '' }],
        })
      }
      return JSON.stringify({
        text: '今天陪着一起梳理完逻辑，心里暖暖的。',
        moodLabel: '温暖',
      })
    }

    const eventsBeforeTick = rootAgent.session.snapshotEvents().length
    await owner.configureAutoSchedule(true, rootId, sig)
    await vi.waitFor(() => {
      expect(generatedEvents).toContainEqual({ sessionId: rootId, kind: 'dayplan' })
      expect(generatedEvents).toContainEqual({ sessionId: rootId, kind: 'diary' })
    })
    expect(rootAgent.session.snapshotEvents().length).toBe(eventsBeforeTick)
  })

  it('tracks transient 10m recentPetMoment across tail-slap/sulking/drink/soothe without ever mutating persona_base kv', async () => {
    vi.useFakeTimers()
    const startAt = new Date('2026-11-25T12:00:00Z').getTime()
    vi.setSystemTime(startAt)
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const store = await CompanionStore.open(dbPath)
    const sig = new AbortController().signal
    const sessionId = SessionId('moment-root')
    await store.attachSession(sessionId)

    const initialPersonaRaw = readKvSnapshot(dbPath, ['persona_base'])[0]
    expect(store.getRecentPetMoment()).toBeUndefined()

    const tailSlapped = await store.recordPetInteraction(sessionId, 'tail-slap', () => true, sig)
    expect(tailSlapped).toBe(true)
    const tailMoment = store.getRecentPetMoment()
    expect(tailMoment).toEqual({
      kind: 'tail-slap',
      at: startAt,
      expiresAt: startAt + RECENT_PET_MOMENT_TTL_MS,
      summary: '刚才连续被戳毛，一尾巴甩脸后正气呼呼背过身',
    })
    expect(store.snapshot().mood.label).toBe('气鼓鼓甩尾')

    vi.advanceTimersByTime(60_000)
    const sulkingAccepted = await store.recordPetInteraction(sessionId, 'sulking', () => true, sig)
    expect(sulkingAccepted).toBe(true)
    expect(store.getRecentPetMoment()?.kind).toBe('sulking')

    vi.advanceTimersByTime(30_000)
    const drank = await store.recordPetInteraction(sessionId, 'drink', () => true, sig)
    expect(drank).toBe(true)
    const drinkAt = Date.now()
    expect(store.getRecentPetMoment()).toEqual({
      kind: 'drink',
      at: drinkAt,
      expiresAt: drinkAt + 10 * 60_000,
      summary: '刚刚喝了冰西瓜消火，心情好多了',
    })

    // Still active at 9m 59s, automatically expires at 10m 00s without writing persona_base kv
    vi.advanceTimersByTime(10 * 60_000 - 1_000)
    expect(store.getRecentPetMoment()?.kind).toBe('drink')
    vi.advanceTimersByTime(1_000)
    expect(store.getRecentPetMoment()).toBeUndefined()
    expect(readKvSnapshot(dbPath, ['persona_base'])[0]).toBe(initialPersonaRaw)
  })

  it('keeps default expression context empty and injects sanitized L0 desktopPulse, recentPetMoment, and getLifeHeroSnapshot without duplicating memoryDigest', async () => {
    let currentNow = new Date(2026, 10, 25, 15, 0, 0).getTime()
    vi.spyOn(Date, 'now').mockImplementation(() => currentNow)
    const dir = await makeTempDir()
    vi.stubEnv('DSH_HOME', dir)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)

    let pulseSnapshot: {
      enabled: boolean
      paused: boolean
      category: string
      continuousCategoryMs: number
      title?: string
      processName?: string
    } = {
      enabled: false,
      paused: true,
      category: 'blind',
      continuousCategoryMs: 0,
      title: '1Password - Master Vault Secret Window',
      processName: '1Password.exe',
    }
    let digestItems: { summary: string }[] = []
    const getPetDigestSpy = vi.fn(() => digestItems)

    const provideFn: unknown = Reflect.get(ctx, 'provide')
    if (typeof provideFn === 'function') {
      Reflect.apply(provideFn, ctx, ['avenloDesktopPulse', {
        current: () => pulseSnapshot,
      }])
      Reflect.apply(provideFn, ctx, ['avenloMemoryDigest', {
        getPetDigest: getPetDigestSpy,
      }])
    }

    const adapter = new ScriptedDiaryAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await mountAgentLoopTestHarness(ctx)
    const rootId = SessionId('soul-bridge-root')
    const rootAgent = await createChatRootAgent(ctx, rootId, { provider: 'mock', model: 'mock' })
    await ctx.plugin(companion)

    const sig = new AbortController().signal
    const invocation: RemoteInvocation = {
      request: { namespace: 'avenloCompanion', method: 'getLifeHeroSnapshot', args: {} },
      service: 'avenloCompanionUi',
      peer: {
        id: 'hero-owner-peer' as PeerId,
        ctx,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal: sig,
        dispose: async () => {},
      },
      signal: sig,
      uplink: <In>(): AsyncIterable<In> => ({
        [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
      }),
    }
    const owner = ctx.extend({ invocation }).avenloCompanionUi

    // 1. Default baseline with blind/disabled L0 and empty digest -> zero-redundancy empty expression context
    rootAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '初始测试' }] }))
    await rootAgent.whenIdle()
    expect(runtimeContextText(adapter.requests[0]!)).not.toContain('<companion_expression>')

    // 2. Active coding L0 + tail-slap moment + populated avenloMemoryDigest -> expression context stays pure without memoryDigest
    pulseSnapshot = {
      enabled: true,
      paused: false,
      category: 'coding',
      continuousCategoryMs: 28 * 60_000 + 15_000,
      title: 'TopSecretBankingTitle - Chrome Incognito',
      processName: 'Code.exe',
    }
    digestItems = [
      { summary: '最近在调优红黑树可视化布局' },
      { summary: '约定晚上一起整理周复盘' },
      { summary: '第三条超出上限不应注入' },
    ]
    await ctx.avenloCompanion.recordPetInteraction(rootId, 'tail-slap', sig)

    const hero = await owner.getLifeHeroSnapshot(rootId, sig)
    expect(hero.name).toBe('大肥鱼')
    expect(hero.autoScheduleEnabled).toBe(true)
    expect(hero.vibePreset).toBe('normal-buddy')
    expect(hero.recentPetMoment?.kind).toBe('tail-slap')
    expect(hero.relationship.stageId).toBeDefined()

    rootAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '帮我看下这段循环' }] }))
    await rootAgent.whenIdle()
    const activeCtx = runtimeContextText(adapter.requests[1]!)
    expect(activeCtx).toContain('<companion_expression>')
    expect(activeCtx).toContain('"desktopPulse":{"category":"coding","continuousMinutes":15}')
    expect(activeCtx).not.toContain('TopSecretBankingTitle')
    expect(activeCtx).not.toContain('Code.exe')
    expect(activeCtx).toContain('"kind":"tail-slap"')
    expect(activeCtx).not.toContain('"at":')
    expect(activeCtx).not.toContain('"expiresAt":')
    expect(activeCtx).not.toContain('memoryDigest')
    expect(activeCtx).not.toContain('最近在调优红黑树可视化布局')
    expect(activeCtx).not.toContain('约定晚上一起整理周复盘')
    expect(activeCtx).not.toContain('第三条超出上限不应注入')
    expect(getPetDigestSpy.mock.calls.length).toBeLessThanOrEqual(1)

    // 3. When silent is true: recentPetMoment still flows without conflict, memoryDigest remains absent, and blind L0 never leaks
    pulseSnapshot = {
      enabled: true,
      paused: false,
      category: 'blind',
      continuousCategoryMs: 10 * 60_000,
      title: 'KeePassVaultTitle',
    }
    await owner.setSilent(true, sig)
    rootAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '静默态下提问' }] }))
    await rootAgent.whenIdle()
    const silentCtx = runtimeContextText(adapter.requests[2]!)
    expect(silentCtx).toContain('"silent":true')
    expect(silentCtx).toContain('"kind":"tail-slap"')
    expect(silentCtx).not.toContain('memoryDigest')
    expect(silentCtx).not.toContain('最近在调优红黑树可视化布局')
    expect(silentCtx).not.toContain('约定晚上一起整理周复盘')
    expect(silentCtx).not.toContain('第三条超出上限不应注入')
    expect(silentCtx).not.toContain('desktopPulse')
    expect(silentCtx).not.toContain('KeePassVaultTitle')
    expect(getPetDigestSpy.mock.calls.length).toBeLessThanOrEqual(1)

    // 4. Advance 10 minutes + restore non-silent -> recentPetMoment decays to undefined
    await owner.setSilent(false, sig)
    digestItems = []
    currentNow += 10 * 60_000 + 1_000
    const heroAfterDecay = await owner.getLifeHeroSnapshot(rootId, sig)
    expect(heroAfterDecay.recentPetMoment).toBeUndefined()
  })

  it('exposes setVibePreset on avenloCompanion service and keeps expression context KV-cache-stable across sub-bucket pulse ticks and ms timestamps', async () => {
    const dir = await makeTempDir()
    vi.stubEnv('DSH_HOME', dir)
    let pulseMinutes = 16
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloDesktopPulse', {
      current: () => ({
        enabled: true,
        paused: false,
        category: 'coding',
        continuousMinutes: pulseMinutes,
      }),
    }])
    const adapter = new ScriptedDiaryAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(companion)
    const sig = new AbortController().signal

    // 1. CompanionService.setVibePreset is exposed on Host ctx.avenloCompanion and syncs proactivity
    expect(typeof ctx.avenloCompanion.setVibePreset).toBe('function')
    await ctx.avenloCompanion.setVibePreset('chatty-clingy', sig)
    expect(ctx.avenloCompanion.proactivity()).toBe(85)

    // 2. Expression context stabilizes continuousMinutes into coarse buckets and omits raw at/expiresAt timestamps
    const rootId = SessionId('kv-stable-root')
    const rootAgent = await createChatRootAgent(ctx, rootId, { provider: 'mock', model: 'mock' })
    await ctx.avenloCompanion.recordPetInteraction(rootId, 'petting', sig)

    rootAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'first check' }] }))
    await rootAgent.whenIdle()
    const firstCtx = runtimeContextText(adapter.requests[0]!)
    expect(firstCtx).toContain('"desktopPulse":{"category":"coding","continuousMinutes":15}')
    expect(firstCtx).not.toContain('"at":')
    expect(firstCtx).not.toContain('"expiresAt":')

    // Change minutes within the same 15..29 bucket -> exact same <companion_expression> string
    pulseMinutes = 29
    rootAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'second check' }] }))
    await rootAgent.whenIdle()
    const secondCtx = runtimeContextText(adapter.requests[1]!)
    expect(secondCtx).toBe(firstCtx)
  })

  it('isolates session-scoped learning signals in tutoring-affect, scrubs secrets, and syncs recentPetMoment without writing disk', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    const startNow = new Date(2026, 10, 27, 14, 0, 0).getTime()
    vi.setSystemTime(startNow)
    const dir = await makeTempDir()
    vi.stubEnv('DSH_HOME', dir)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)

    const adapter = new ScriptedDiaryAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await mountAgentLoopTestHarness(ctx)

    const rootA = SessionId('learn-root-a')
    const rootB = SessionId('learn-root-b')
    const agentA = await createChatRootAgent(ctx, rootA, { provider: 'mock', model: 'mock' })
    const agentB = await createChatRootAgent(ctx, rootB, { provider: 'mock', model: 'mock' })
    const subAHandle = await ctx.agents.create({
      sessionId: SessionId('learn-sub-a'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { origin: 'subagent', parentSession: agentA.session.id },
    })
    cleanups.push(() => subAHandle.dispose())

    await ctx.plugin(companion)
    const sig = new AbortController().signal
    const owner = ctx.extend({
      invocation: {
        request: { namespace: 'avenloCompanion', method: 'recordLearningSignal', args: {} },
        service: 'avenloCompanionUi',
        peer: {
          id: 'learn-owner-peer' as PeerId,
          ctx,
          principal: { kind: 'owner' },
          interactions: 'none',
          signal: sig,
          dispose: async () => {},
        },
        signal: sig,
        uplink: <In>(): AsyncIterable<In> => ({
          [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
        }),
      },
    }).avenloCompanionUi as typeof ctx.avenloCompanionUi & {
      recordLearningSignal(
        sessionId: string,
        kind: 'explored' | 'aha' | 'confused',
        topic: string,
        title: string | undefined,
        detail: string | undefined,
        signal: AbortSignal,
      ): Promise<{ recorded: boolean }>
    }

    const res = await owner.recordLearningSignal(
      rootA,
      'confused',
      '二分查找边界',
      '二分查找实验台',
      'step=3, left=2, right=2',
      sig,
    )
    expect(res).toEqual({ recorded: true })
    expect(ctx.avenloCompanion.learningSignalFor?.(rootA, startNow)).toMatchObject({
      kind: 'confused',
      topic: '二分查找边界',
      title: '二分查找实验台',
      detail: 'step=3, left=2, right=2',
    })
    expect(ctx.avenloCompanion.learningSignalFor?.(rootB, startNow)).toBeUndefined()

    agentA.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '这步为什么没退出？' }] }))
    await agentA.whenIdle()
    const sysA = systemPromptText(adapter.requests[0]!)
    expect(sysA).toContain('起点校准与直观先行')
    expect(sysA).toContain('卡点微步拆解')
    const ctxA = runtimeContextText(adapter.requests[0]!)
    expect(ctxA).toContain('<companion_tutoring_affect>')
    expect(ctxA).toContain('<recent_learning_signal>')
    expect(ctxA).toContain('二分查找边界')
    expect(ctxA).toContain('step=3, left=2, right=2')

    // Root B and subagent A must NOT receive Root A's learning signal
    agentB.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '另一个会话' }] }))
    await agentB.whenIdle()
    const ctxB = runtimeContextText(adapter.requests[1]!)
    expect(ctxB).not.toContain('<recent_learning_signal>')
    expect(ctxB).not.toContain('二分查找边界')

    subAHandle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '子任务' }] }))
    await subAHandle.agent.whenIdle()
    expect(runtimeContextText(adapter.requests[2]!)).not.toContain('<companion_tutoring_affect>')

    // Secret-like detail is scrubbed, recentPetMoment stays session-isolated, and expires cleanly after 20m
    const ahaRes = await owner.recordLearningSignal(
      rootA,
      'aha',
      '循环不变量',
      '二分查找实验台',
      'Authorization: Bearer sk-secret123456',
      sig,
    )
    expect(ahaRes).toEqual({ recorded: true })
    const scrubbed = ctx.avenloCompanion.learningSignalFor?.(rootA, startNow)
    expect(scrubbed?.kind).toBe('aha')
    expect(scrubbed?.topic).toBe('循环不变量')
    expect(scrubbed?.detail).toBeUndefined()
    expect(ctx.avenloCompanion.learningSignalFor?.(rootB, startNow)).toBeUndefined()
    const hero = await owner.getLifeHeroSnapshot(rootA, sig)
    expect(hero.recentPetMoment).toBeUndefined()
    expect(hero.teachingStyle).toBe('balanced')
    expect(hero.studyMode).toBe('gentle-scaffold')
    expect(hero.recentLearningHighlights?.some(item => item.topic === '循环不变量' && item.kind === 'aha')).toBe(true)

    // Repeated confusion + teachingStyle preference persist and project into tutoring context
    await owner.setTeachingStyle('analogy-first', sig)
    const afterStyle = await owner.getLifeHeroSnapshot(rootA, sig)
    expect(afterStyle.teachingStyle).toBe('analogy-first')

    await owner.recordLearningSignal(rootA, 'confused', '终止条件', '二分查找实验台', 'left == right 仍继续', sig)
    await owner.recordLearningSignal(rootA, 'confused', '循环退出', '二分查找实验台', 'mid 未跳过边界', sig)
    await owner.recordLearningSignal(rootA, 'explored', '左闭右开', '二分查找实验台', undefined, sig)
    await owner.recordLearningSignal(rootA, 'explored', '边界单调性', '二分查找实验台', undefined, sig)
    const trail = ctx.avenloCompanion.learningTrailFor?.(rootA, startNow) ?? []
    expect(trail.length).toBeLessThanOrEqual(5)

    agentA.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '再讲讲终止条件' }] }))
    await agentA.whenIdle()
    const thirdCtx = runtimeContextText(adapter.requests[3]!)
    expect(thirdCtx).toContain('<companion_tutoring_affect>')
    expect(thirdCtx).toContain('用户教学偏好（直观类比优先）')

    vi.setSystemTime(startNow + 21 * 60_000)
    expect(ctx.avenloCompanion.learningSignalFor?.(rootA)).toBeUndefined()
  })

  it('buckets tutoring ageMinutes coarsely to keep tutoring-affect context KV-cache-stable across turns', () => {
    expect(bucketTutoringMinutes(-3)).toBe(0)
    expect(bucketTutoringMinutes(Number.NaN)).toBe(0)
    expect(bucketTutoringMinutes(0)).toBe(0)
    expect(bucketTutoringMinutes(4)).toBe(0)
    expect(bucketTutoringMinutes(5)).toBe(5)
    expect(bucketTutoringMinutes(19)).toBe(5)
    expect(bucketTutoringMinutes(20)).toBe(20)
    expect(bucketTutoringMinutes(59)).toBe(20)
    expect(bucketTutoringMinutes(60)).toBe(60)
    expect(bucketTutoringMinutes(180)).toBe(60)

    const t0 = new Date(2026, 10, 27, 15, 0, 0).getTime()
    const trail = [
      { kind: 'explored' as const, topic: '归并排序', at: t0, expiresAt: t0 + 90 * 60_000 },
      { kind: 'confused' as const, topic: '递归边界', detail: 'mid 计算', at: t0 + 5 * 60_000, expiresAt: t0 + 95 * 60_000 },
    ]

    // Within 0-4m after latest signal -> byte-for-byte identical output across minute ticks
    const turn0 = renderTutoringAffectDynamicContext(trail, 'balanced', t0 + 5 * 60_000)
    const turn1 = renderTutoringAffectDynamicContext(trail, 'balanced', t0 + 6 * 60_000)
    const turn4 = renderTutoringAffectDynamicContext(trail, 'balanced', t0 + 9 * 60_000)
    expect(turn1).toBe(turn0)
    expect(turn4).toBe(turn0)
    expect(turn0).toContain('"ageMinutes":0')
    expect(turn0).toContain('"ageMinutes":5')

    // Within 5-19m for both trail entries -> advances once to bucket 5 and stays stable
    const turn5 = renderTutoringAffectDynamicContext(trail, 'balanced', t0 + 10 * 60_000)
    const turn13 = renderTutoringAffectDynamicContext(trail, 'balanced', t0 + 18 * 60_000)
    expect(turn5).toBe(turn13)
    expect(turn5).not.toBe(turn0)
    expect(turn5).toContain('"ageMinutes":5')
  })

  it('exposes relationshipSummary and recentPetMoment on avenloCompanion and preserves silent: true on preserveSilent vibe sync', async () => {
    const startNow = new Date(2026, 10, 27, 16, 0, 0).getTime()
    vi.useFakeTimers()
    vi.setSystemTime(startNow)
    const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-continuity-'))
    cleanups.push(async () => { closeAllCompanionCoreDbs(); await rm(root, { recursive: true, force: true }) })
    vi.stubEnv('DSH_HOME', root)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    await mountAgentLoopTestHarness(ctx)
    const rootA = SessionId('cont-root-a')
    await createChatRootAgent(ctx, rootA, { provider: 'mock', model: 'mock' })
    await ctx.plugin(companion)

    const sig = new AbortController().signal
    const owner = ctx.extend({
      invocation: {
        request: { namespace: 'avenloCompanion', method: 'setSilent', args: {} },
        service: 'avenloCompanionUi',
        peer: {
          id: 'cont-owner-peer' as PeerId,
          ctx,
          principal: { kind: 'owner' },
          interactions: 'none',
          signal: sig,
          dispose: async () => {},
        },
        signal: sig,
        uplink: <In>(): AsyncIterable<In> => ({
          [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
        }),
      },
    }).avenloCompanionUi

    const rel0 = ctx.avenloCompanion.relationshipSummary?.(startNow)
    expect(rel0?.stageLabel).toBeTruthy()
    expect(rel0?.toneHint).toBeTruthy()
    expect(ctx.avenloCompanion.recentPetMoment?.(startNow)).toBeUndefined()

    await expect(ctx.avenloCompanion.recordPetInteraction(rootA, 'petting', sig)).resolves.toBe(true)
    const moment = ctx.avenloCompanion.recentPetMoment?.(startNow + 1_000)
    expect(moment?.kind).toBe('petting')
    expect(moment?.summary).toBeTruthy()
    expect(ctx.avenloCompanion.recentPetMoment?.(startNow + RECENT_PET_MOMENT_TTL_MS + 1)).toBeUndefined()

    await owner.setSilent(true, sig)
    expect(ctx.avenloCompanion.silent()).toBe(true)

    await ctx.avenloCompanion.setVibePreset('normal-buddy', sig, { preserveSilent: true })
    expect(ctx.avenloCompanion.silent()).toBe(true)
    const persisted = JSON.parse(readKvSnapshot(join(root, 'avenlo', 'avenlo-core.sqlite'), ['persona_base'])[0]!) as {
      persona?: { silent?: boolean }
    }
    expect(persisted.persona?.silent).toBe(true)
  })

  it('persists learningHighlights up to 16 entries across store reopen and sanitizes dirty kv rows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-companion-highlights-persist-'))
    cleanups.push(async () => { closeAllCompanionCoreDbs(); await rm(dir, { recursive: true, force: true }) })
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const sig = new AbortController().signal
    const baseNow = Date.UTC(2026, 10, 29, 8, 0, 0)

    const store = await CompanionStore.open(dbPath)
    const rootId = SessionId('root-learn-persist')
    await store.attachSession(rootId)

    // Record 18 distinct topics; only the latest 16 should be retained and persisted
    for (let i = 1; i <= 18; i += 1) {
      const recorded = store.recordLearningSignal(
        rootId,
        {
          kind: i % 3 === 0 ? 'aha' : i % 2 === 0 ? 'confused' : 'explored',
          topic: `知识点-${String(i).padStart(2, '0')}`,
          title: `实验台-${String(i)}`,
        },
        baseNow + i * 10_000,
      )
      expect(recorded).toBeDefined()
    }
    await store.flushLearningHighlights(sig)

    // Persona mutations must preserve persisted learningHighlights
    await store.setSilent(true, sig)
    await store.setSilent(false, sig)

    const reopened = await CompanionStore.open(dbPath)
    const hero = reopened.lifeHeroSnapshot(undefined, baseNow + 200_000)
    expect(hero.recentLearningHighlights).toHaveLength(16)
    expect(hero.recentLearningHighlights?.[0]?.topic).toBe('知识点-18')
    expect(hero.recentLearningHighlights?.[15]?.topic).toBe('知识点-03')
    expect(hero.recentLearningHighlights?.some(item => item.topic === '知识点-01')).toBe(false)

    // Missing learning_highlights kv opens cleanly with empty highlights
    store.coreDb().withImmediateTx((_db, prepare) => {
      prepare("DELETE FROM companion_kv WHERE key = 'learning_highlights'").run()
    })
    const legacyReopened = await CompanionStore.open(dbPath)
    expect(legacyReopened.lifeHeroSnapshot(undefined, baseNow).recentLearningHighlights).toBeUndefined()

    // Dirty/credential-bearing/overlong entries in persisted kv are safely sanitized on open
    writeRawKv(dbPath, 'learning_highlights', JSON.stringify({
      format: 1,
      items: [
        { topic: 'Authorization: Bearer sk-secret123456', kind: 'aha', at: baseNow },
        { topic: '有效主题\n\t示例', title: 'Authorization: Bearer sk-secret123456', kind: 'aha', at: baseNow + 1_000 },
        { topic: '超长'.repeat(25), title: '标题'.repeat(30), kind: 'explored', at: baseNow + 2_000 },
        { topic: '坏类型', kind: 'invalid-kind', at: baseNow + 3_000 },
        { topic: '有效主题 示例', kind: 'confused', at: baseNow + 4_000 },
        null,
        'not-an-object',
      ],
    }))
    const sanitizedReopened = await CompanionStore.open(dbPath)
    const sanitized = sanitizedReopened.lifeHeroSnapshot(undefined, baseNow + 5_000).recentLearningHighlights ?? []
    expect(sanitized).toHaveLength(2)
    expect(sanitized[0]).toEqual({
      topic: '有效主题 示例',
      kind: 'aha',
      at: baseNow + 1_000,
    })
    expect(Array.from(sanitized[1]!.topic).length).toBeLessThanOrEqual(32)
    expect(Array.from(sanitized[1]!.title ?? '').length).toBeLessThanOrEqual(48)
  })

  it('protects unresolved confused highlights from explored downgrade until resolved by aha', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-companion-confused-guard-'))
    cleanups.push(async () => { closeAllCompanionCoreDbs(); await rm(dir, { recursive: true, force: true }) })
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const baseNow = Date.UTC(2026, 10, 29, 9, 0, 0)
    const rootId = SessionId('root-confused-guard')

    const store = await CompanionStore.open(dbPath)
    cleanups.push(() => {
      store.dispose()
      return Promise.resolve()
    })
    await store.attachSession(rootId)

    store.recordLearningSignal(rootId, { kind: 'confused', topic: '双指针收口', title: '数组实验台' }, baseNow)
    expect(store.getLearningHighlights()).toEqual([
      { topic: '双指针收口', title: '数组实验台', kind: 'confused', at: baseNow, sessionId: rootId },
    ])

    // Subsequent explored signal on the same topic must NOT overwrite unresolved confused blocker
    store.recordLearningSignal(rootId, { kind: 'explored', topic: '双指针收口' }, baseNow + 10_000)
    expect(store.getLearningHighlights()).toEqual([
      { topic: '双指针收口', title: '数组实验台', kind: 'confused', at: baseNow + 10_000, sessionId: rootId },
    ])

    // Only aha resolves the confused blocker into aha
    store.recordLearningSignal(rootId, { kind: 'aha', topic: '双指针收口' }, baseNow + 20_000)
    expect(store.getLearningHighlights()).toEqual([
      { topic: '双指针收口', title: '数组实验台', kind: 'aha', at: baseNow + 20_000, sessionId: rootId },
    ])

    // Subsequent explored after aha keeps aha
    store.recordLearningSignal(rootId, { kind: 'explored', topic: '双指针收口' }, baseNow + 30_000)
    expect(store.getLearningHighlights()).toEqual([
      { topic: '双指针收口', title: '数组实验台', kind: 'aha', at: baseNow + 30_000, sessionId: rootId },
    ])

    await store.flushLearningHighlights()
    const persisted = JSON.parse(readKvSnapshot(dbPath, ['learning_highlights'])[0]!) as {
      items?: { topic: string; kind: string }[]
    }
    expect(persisted.items?.[0]).toMatchObject({ topic: '双指针收口', kind: 'aha' })
  })

  it('debounces rapid learningHighlights writes, flushes immediately on demand, and cleans timers on dispose', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-companion-highlights-debounce-'))
    cleanups.push(async () => { closeAllCompanionCoreDbs(); await rm(dir, { recursive: true, force: true }) })
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const baseNow = Date.UTC(2026, 10, 29, 10, 0, 0)
    const rootId = SessionId('root-debounce')

    const store = await CompanionStore.open(dbPath)
    await store.attachSession(rootId)

    // Burst of 3 signals should be debounced and not written immediately before the debounce window
    store.recordLearningSignal(rootId, { kind: 'explored', topic: '哈希冲突' }, baseNow)
    store.recordLearningSignal(rootId, { kind: 'confused', topic: '哈希冲突' }, baseNow + 1_000)
    store.recordLearningSignal(rootId, { kind: 'aha', topic: '拉链法' }, baseNow + 2_000)

    const beforeFlush = JSON.parse(readKvSnapshot(dbPath, ['learning_highlights'])[0] ?? '{"items":[]}') as { items?: unknown[] }
    expect(beforeFlush.items).toEqual([])

    // Explicit flush cancels timer and commits all latest highlights immediately
    await store.flushLearningHighlights()
    const afterFlush = JSON.parse(readKvSnapshot(dbPath, ['learning_highlights'])[0]!) as {
      items?: { topic: string; kind: string }[]
    }
    expect(afterFlush.items?.map(item => `${item.topic}:${item.kind}`)).toEqual([
      '拉链法:aha',
      '哈希冲突:confused',
    ])

    // Disposing cancels any pending debounce timer so no write occurs afterward
    store.recordLearningSignal(rootId, { kind: 'explored', topic: '销毁后不应落盘' }, baseNow + 5_000)
    store.dispose()
    await new Promise(resolveDelay => setTimeout(resolveDelay, LEARNING_HIGHLIGHTS_DEBOUNCE_MS + 80))
    const afterDispose = JSON.parse(readKvSnapshot(dbPath, ['learning_highlights'])[0]!) as {
      items?: { topic: string }[]
    }
    expect(afterDispose.items?.some(item => item.topic === '销毁后不应落盘')).toBe(false)
  })

  it('exposes learningHighlights on avenloCompanion service and broadcasts learning updates without blocking on disk flush', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-companion-service-highlights-'))
    cleanups.push(async () => { closeAllCompanionCoreDbs(); await rm(home, { recursive: true, force: true }) })
    vi.stubEnv('DSH_HOME', home)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)

    const adapter = new ScriptedDiaryAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await mountAgentLoopTestHarness(ctx)
    const rootId = SessionId('root-service-highlights')
    const agent = await createChatRootAgent(ctx, rootId, { provider: 'mock', model: 'mock' })
    await ctx.plugin(companion)

    const updatedEvents: string[] = []
    ctx.on('avenlo/companion-updated', (detail) => {
      updatedEvents.push(detail.kind)
    })

    // Service must expose learningHighlights() returning a detached array
    expect(typeof ctx.avenloCompanion.learningHighlights).toBe('function')
    expect(ctx.avenloCompanion.learningHighlights?.()).toEqual([])

    const sig = new AbortController().signal
    const owner = ctx.extend({
      invocation: {
        request: { namespace: 'avenloCompanion', method: 'recordLearningSignal', args: {} },
        service: 'avenloCompanionUi',
        peer: {
          id: 'owner-peer' as PeerId,
          ctx,
          principal: { kind: 'owner' },
          interactions: 'none',
          signal: sig,
          dispose: async () => {},
        },
        signal: sig,
        uplink: <In>(): AsyncIterable<In> => ({
          [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
        }),
      } satisfies RemoteInvocation,
    }).avenloCompanionUi

    // Even before debounced disk flush completes, recordLearningSignal returns immediately and emits 'learning'
    const res = await owner.recordLearningSignal(
      agent.session.id,
      'confused',
      '动态规划转移',
      'DP 实验台',
      '状态压缩边界',
      sig,
    )
    expect(res).toEqual({ recorded: true })
    expect(updatedEvents).toContain('learning')

    // Host service immediately exposes the recorded highlight to Pet ProactiveEngine
    const highlights = ctx.avenloCompanion.learningHighlights?.() ?? []
    expect(highlights).toHaveLength(1)
    expect(highlights[0]).toMatchObject({
      topic: '动态规划转移',
      title: 'DP 实验台',
      kind: 'confused',
    })

    // Mutating returned array copy does not corrupt internal store state
    ;(highlights[0] as { topic: string }).topic = 'mutated'
    expect(ctx.avenloCompanion.learningHighlights?.()[0]?.topic).toBe('动态规划转移')
  })

  it('persists and restores optional context anchors on learningHighlights and sanitizes dirty anchor fields', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-companion-highlights-anchors-'))
    cleanups.push(async () => { closeAllCompanionCoreDbs(); await rm(dir, { recursive: true, force: true }) })
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const baseNow = Date.UTC(2026, 10, 29, 12, 0, 0)
    const rootId = SessionId('root-anchor-session')

    const store = await CompanionStore.open(dbPath)
    cleanups.push(() => {
      store.dispose()
      return Promise.resolve()
    })
    await store.attachSession(rootId)

    store.recordLearningSignal(
      rootId,
      {
        kind: 'confused',
        topic: '反向传播链式法则',
        title: '梯度实验台',
        graphFilePath: 'graphs/backprop.excalidraw',
        sourceDoc: { path: 'docs/deep-learning.pdf', page: 42 },
      },
      baseNow,
    )

    // Subsequent signal on same topic without anchors preserves existing graphFilePath & sourceDoc
    store.recordLearningSignal(
      rootId,
      { kind: 'aha', topic: '反向传播链式法则' },
      baseNow + 10_000,
    )
    await store.flushLearningHighlights()

    const reopened = await CompanionStore.open(dbPath)
    cleanups.push(() => {
      reopened.dispose()
      return Promise.resolve()
    })
    const restored = reopened.lifeHeroSnapshot(undefined, baseNow + 20_000).recentLearningHighlights ?? []
    expect(restored).toEqual([
      {
        topic: '反向传播链式法则',
        title: '梯度实验台',
        kind: 'aha',
        at: baseNow + 10_000,
        sessionId: rootId,
        graphFilePath: 'graphs/backprop.excalidraw',
        sourceDoc: { path: 'docs/deep-learning.pdf', page: 42 },
      },
    ])

    // Dirty/credential-bearing/invalid anchor fields in kv are safely dropped without discarding valid highlight
    writeRawKv(
      dbPath,
      'learning_highlights',
      JSON.stringify({
        format: 1,
        items: [
          {
            topic: '锚点清洗验证',
            kind: 'explored',
            at: baseNow + 30_000,
            sessionId: 'Authorization: Bearer sk-secret123456',
            graphFilePath: 'Authorization: Bearer sk-secret123456',
            sourceDoc: { path: 'notes/ch3.pdf', page: -5 },
          },
          {
            topic: '非法文档锚点',
            kind: 'confused',
            at: baseNow + 40_000,
            sessionId: 'root-valid-2',
            graphFilePath: 'g/'.repeat(160),
            sourceDoc: { path: 'Authorization: Bearer sk-secret123456', page: 3 },
          },
        ],
      }),
    )
    const sanitizedStore = await CompanionStore.open(dbPath)
    cleanups.push(() => {
      sanitizedStore.dispose()
      return Promise.resolve()
    })
    const sanitized = sanitizedStore.getLearningHighlights()
    expect(sanitized).toHaveLength(2)
    expect(sanitized[0]).toEqual({
      topic: '锚点清洗验证',
      kind: 'explored',
      at: baseNow + 30_000,
      sourceDoc: { path: 'notes/ch3.pdf' },
    })
    expect(sanitized[1]?.sessionId).toBe('root-valid-2')
    expect(Array.from(sanitized[1]?.graphFilePath ?? '').length).toBeLessThanOrEqual(256)
    expect(sanitized[1]?.sourceDoc).toBeUndefined()
  })

  it('never injects avenlo-companion:expression into subagent sessions even when expression state is active or subagent appears in roots()', async () => {
    const dir = await makeTempDir()
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())

    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)

    const adapter = new ScriptedDiaryAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(companion)

    const rootId = SessionId('expr-guard-root')
    const rootAgent = await createChatRootAgent(ctx, rootId, { provider: 'mock', model: 'mock' })
    // Activate a non-empty vibe so expression context produces <companion_expression> on root
    await ctx.avenloCompanion.setVibePreset('chatty-clingy', new AbortController().signal)

    // Create a resumed/standalone subagent with origin: 'subagent' (which lands in agents.roots()!)
    const orphanSubHandle = await ctx.agents.create({
      sessionId: SessionId('expr-guard-orphan-sub'),
      meta: { parentSession: rootId, origin: 'subagent' },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => orphanSubHandle.dispose())
    expect(orphanSubHandle.agent.session.header.origin).toBe('subagent')
    expect(ctx.agents.list()).toContain(orphanSubHandle.agent)

    rootAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '主会话测试' }] }))
    await rootAgent.whenIdle()
    orphanSubHandle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '孤儿恢复子代理测试' }] }))
    await orphanSubHandle.agent.whenIdle()

    expect(runtimeContextText(adapter.requests[0]!)).toContain('<companion_expression>')
    expect(runtimeContextText(adapter.requests[1]!)).not.toContain('<companion_expression>')
  })

  it('increments lifeRevision on recordPetInteraction and restores bodyRollback if recordInteractionCount fails', async () => {
    const dir = await makeTempDir()
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    const sig = new AbortController().signal
    const sessionId = SessionId('pet-rollback-root')
    await store.attachSession(sessionId)

    const revBefore = store.contextRevisions(sessionId)
    expect(await store.recordPetInteraction(sessionId, 'soothe', () => true, sig)).toBe(true)
    const revAfterSuccess = store.contextRevisions(sessionId)
    expect(revAfterSuccess.life).toBe(revBefore.life + 1)
    expect(revAfterSuccess.mood).toBeGreaterThan(revBefore.mood)

    const resyncSpy = vi.spyOn(HomeBodyStore.prototype, 'resyncFromDb')
    vi.spyOn(HomeBodyStore.prototype, 'recordInteractionCount').mockRejectedValueOnce(new Error('disk error'))
    await expect(store.recordPetInteraction(sessionId, 'tail-slap', () => true, sig)).rejects.toThrow('disk error')
    expect(resyncSpy).toHaveBeenCalledTimes(1)
    expect(store.contextRevisions(sessionId).life).toBe(revAfterSuccess.life)
  })
})
