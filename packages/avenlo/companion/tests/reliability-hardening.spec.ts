import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { HomeBodyStore } from '../src/body-store.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CompanionGenerationBridge } from '../src/generation.ts'
import * as companion from '../src/index.ts'
import { CompanionLifeScheduler } from '../src/life-scheduler.ts'
import { HomeLifeStore } from '../src/life-store.ts'
import { CompanionStore } from '../src/store.ts'

class EchoAdapter extends LlmAdapter {
  replyText: ((request: GenerateOptions) => string) | undefined
  onRequest: ((request: GenerateOptions, index: number) => Promise<void> | void) | undefined
  private count = 0
  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    const index = this.count++
    await this.onRequest?.(request, index)
    const text = this.replyText?.(request) ?? 'ok'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: (() => Promise<void>)[] = []
const dirs: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => {})
  }
  closeAllCompanionCoreDbs()
  for (const dir of dirs.splice(0)) {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-companion-hardening-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  }
})

async function tempHome(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-hardening-'))
  dirs.push(root)
  return root
}

describe('companion reliability & performance hardening', () => {
  it('cleans up agent scopes synchronously on agent/disposed, skips subagents, and exposes lightweight moodLabel', async () => {
    const root = await tempHome()
    vi.stubEnv('DSH_HOME', root)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())

    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(BasicCompactionEngine)
    await ctx.plugin(TokenMeter)
    ctx.llm.registerAdapter(['mock'], new EchoAdapter())

    const attachSpy = vi.spyOn(CompanionStore.prototype, 'attachSession')
    const detachSpy = vi.spyOn(CompanionStore.prototype, 'detachSession')
    await ctx.plugin(companion)

    await mountAgentLoopTestHarness(ctx)
    const rootHandle = await ctx.agents.create({
      sessionId: SessionId('comp-root-live'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { agentPreset: 'chat' },
    })
    const rootAgent = rootHandle.agent
    expect(attachSpy).toHaveBeenCalledTimes(1)

    const service = ctx.get('avenloCompanion')
    expect(service?.moodLabel?.()).toBe('平静')

    // Spawned subagents must not be tracked/installed in Companion's per-root map.
    const subHandle = await ctx.agents.create({
      sessionId: SessionId('comp-sub-child'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { origin: 'subagent', parentSession: rootAgent.session.id },
    })
    cleanups.push(() => subHandle.dispose())
    expect(attachSpy).toHaveBeenCalledTimes(1)

    // Pre-warm expression context cache before disposal and verify clean teardown on agent/disposed.
    rootAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }))
    await rootAgent.whenIdle()
    expect(service?.contextCacheTelemetry?.().misses).toBeGreaterThanOrEqual(1)

    await rootHandle.dispose()
    expect(detachSpy).toHaveBeenCalledWith(rootAgent.session.id)
    expect(service?.snapshotFor(rootAgent.session.id).posture).toBeUndefined()
  })

  it('serves ambientNow, relationshipSummary, lifeHeroSnapshot, currentAnger, and expressionSnapshotInputs without full-history or cycleCalendar cloning', async () => {
    const root = await tempHome()
    const store = await CompanionStore.open(join(root, 'avenlo-core.sqlite'))
    cleanups.push(async () => {
      store.dispose()
      await store.idle()
    })

    const sig = new AbortController().signal
    await store.applyLife(
      {
        kind: 'dayplan',
        date: '2026-11-10',
        title: '历史计划',
        mood: '平静',
        items: [{ start: '09:00', end: '12:00', activity: '阅读', location: '书桌', detail: '', with: '' }],
      },
      { human: true },
      sig,
    )
    await store.applyLife(
      { kind: 'diary', date: '2026-11-12', text: '认真推进了模块化。', moodLabel: '明朗' },
      { human: true },
      sig,
    )

    const now = new Date(2026, 10, 13, 14, 15, 0).getTime()
    const lifeOverviewSpy = vi.spyOn(HomeLifeStore.prototype, 'overview')
    const bodyOverviewSpy = vi.spyOn(HomeBodyStore.prototype, 'overview')

    const ambient = store.ambientNow(SessionId('root-a'), now)
    const rel = store.relationshipSummary(now, 3)
    const hero = store.lifeHeroSnapshot(SessionId('root-a'), now, 3)
    const anger = store.currentAnger(now)
    const expr = store.expressionSnapshotInputs(SessionId('root-a'), now, 3)

    expect(lifeOverviewSpy).not.toHaveBeenCalled()
    expect(bodyOverviewSpy).not.toHaveBeenCalled()
    expect(ambient.simulated).toBe(true)
    expect(rel.companionDays).toBeGreaterThanOrEqual(1)
    expect(hero.relationship).toEqual(rel)
    expect(anger).toBeGreaterThanOrEqual(0)
    expect(expr.ambient.activity).toBe(ambient.activity)
  })

  it('coarsens renderContext capturedAt to a local hour anchor so intra-hour calls preserve KV prefix stability', async () => {
    const root = await tempHome()
    vi.stubEnv('DSH_HOME', root)
    const store = await CompanionStore.open(join(root, 'avenlo-core.sqlite'))
    const ctx = new Context()
    cleanups.push(async () => {
      bridge.dispose()
      store.dispose()
      await ctx.fiber.dispose()
    })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    const adapter = new EchoAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('kv-anchor-root'), { provider: 'mock', model: 'mock' })
    const lifetime = new AbortController()
    const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)

    const startOfHour = new Date(2026, 10, 13, 14, 0, 0).getTime()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(startOfHour + 5 * 60_000)

    let turn1Started!: () => void
    let releaseTurn1!: () => void
    let turn2Started!: () => void
    let releaseTurn2!: () => void
    const turn1Ready = new Promise<void>((resolveReady) => { turn1Started = resolveReady })
    const turn1Gate = new Promise<void>((resolveGate) => { releaseTurn1 = resolveGate })
    const turn2Ready = new Promise<void>((resolveReady) => { turn2Started = resolveReady })
    const turn2Gate = new Promise<void>((resolveGate) => { releaseTurn2 = resolveGate })
    cleanups.push(async () => {
      releaseTurn1()
      releaseTurn2()
    })
    adapter.onRequest = async (_request, index) => {
      if (index === 0) {
        turn1Started()
        await turn1Gate
      } else if (index === 1) {
        turn2Started()
        await turn2Gate
      }
    }

    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'turn 1' }] }))
    await turn1Ready
    const receipt = await bridge.enqueue(agent, 'diary', '2026-11-13', lifetime.signal)
    expect(receipt.requestId).toBeTruthy()
    releaseTurn1()
    await turn2Ready

    const renderedAt05 = bridge.renderContext(agent, lifetime.signal)
    expect(renderedAt05).toContain(new Date(startOfHour).toISOString())

    nowSpy.mockReturnValue(startOfHour + 14 * 60_000)
    const renderedAt14 = bridge.renderContext(agent, lifetime.signal)
    expect(renderedAt14).toBe(renderedAt05)

    nowSpy.mockReturnValue(startOfHour + 65 * 60_000)
    const renderedNextHour = bridge.renderContext(agent, lifetime.signal)
    expect(renderedNextHour).toContain(new Date(startOfHour + 3_600_000).toISOString())
    expect(renderedNextHour).not.toBe(renderedAt05)

    releaseTurn2()
    await agent.whenIdle()
  })

  it('prevents schedule failure from starving dayplan/diary/reviews and applies independent per-slot cooldown', async () => {
    const root = await tempHome()
    vi.stubEnv('DSH_HOME', root)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    const adapter = new EchoAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const provideFn: unknown = Reflect.get(ctx, 'provide')
    if (typeof provideFn === 'function') {
      Reflect.apply(provideFn, ctx, ['agentDefaultModel', {
        currentSelection: () => ({ provider: 'mock', model: 'mock' }),
      }])
    }
    const store = await CompanionStore.open(join(root, 'avenlo', 'avenlo-core.sqlite'))
    const lifetime = new AbortController()
    const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
    const scheduler = new CompanionLifeScheduler(ctx, store, bridge, lifetime.signal)
    cleanups.push(async () => {
      await scheduler.dispose()
      bridge.dispose()
      store.dispose()
    })

    let scheduleAttempts = 0
    let failSchedule = true
    const originalPrepare = ctx.llm.prepareCall.bind(ctx.llm)
    vi.spyOn(ctx.llm, 'prepareCall').mockImplementation(async (options, signal, configure) => {
      const prepared = await originalPrepare(options, signal, configure)
      return {
        ...prepared,
        stream: async function* (req: Parameters<typeof prepared.stream>[0]) {
          const text = req.messages.flatMap(m => m.content).map(p => (p.type === 'text' ? p.text : '')).join('\n')
          if (text.includes('模拟作息演化')) {
            scheduleAttempts += 1
            if (failSchedule) throw new Error('transient schedule error')
            yield { type: 'text-delta', index: 0, text: JSON.stringify({ wakeHour: 8, sleepHour: 23, note: '恢复后的作息', blocks: [] }) }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          if (text.includes('模拟日程')) {
            yield {
              type: 'text-delta',
              index: 0,
              text: JSON.stringify({
                title: '非饥饿日程',
                mood: '清醒',
                dayType: '周日',
                hint: '正常生成',
                items: [{ start: '00:00', end: '24:00', activity: '看书', location: '窗边', detail: '', with: '' }],
              }),
            }
          } else if (text.includes('模拟日记')) {
            yield { type: 'text-delta', index: 0, text: JSON.stringify({ text: '未被前面失败阻塞的日记。', moodLabel: '顺畅' }) }
          } else {
            yield { type: 'text-delta', index: 0, text: JSON.stringify({ text: '未被前面失败阻塞的复盘。' }) }
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      } as never
    })

    // Seed 2 prior diaries in 2026-11 so active-user schedule evolution and monthly review (>=3 diaries with today's diary) are both due.
    await store.applyLife(
      { kind: 'diary', date: '2026-11-02', text: '月初第一篇前置记录', moodLabel: '平静' },
      { human: true },
      lifetime.signal,
    )
    await store.applyLife(
      { kind: 'diary', date: '2026-11-03', text: '月初第二篇前置记录', moodLabel: '平稳' },
      { human: true },
      lifetime.signal,
    )

    // Sunday Nov 1, 2026 23:10: schedule, dayplan, diary, weekly review, and monthly review are all due.
    const t0 = new Date(2026, 10, 1, 23, 10, 0).getTime()
    vi.spyOn(Date, 'now').mockReturnValue(t0)
    await scheduler.runSilentBackgroundCheck(t0)

    expect(scheduleAttempts).toBe(1)
    const afterT0 = store.lifeOverview('2026-11-01')
    expect(afterT0.tomorrow?.title).toBe('非饥饿日程')
    expect(afterT0.diary.some(d => d.date === '2026-11-01' && d.text.includes('未被前面失败阻塞的日记'))).toBe(true)
    expect(afterT0.reviews.some(r => r.kind === 'weekly')).toBe(true)
    expect(afterT0.reviews.some(r => r.kind === 'monthly' && r.key === '2026-11')).toBe(true)

    // Within schedule's 5-minute independent cooldown (+2m), schedule must stay cooled down instead of hammering retries.
    await scheduler.runSilentBackgroundCheck(t0 + 2 * 60_000)
    expect(scheduleAttempts).toBe(1)

    // Once cooldown expires (+6m) and transient fault clears, schedule recovers cleanly.
    failSchedule = false
    await scheduler.runSilentBackgroundCheck(t0 + 6 * 60_000)
    expect(scheduleAttempts).toBe(2)
    expect(store.lifeOverview('2026-11-01').schedule.note).toBe('恢复后的作息')
  })
})
