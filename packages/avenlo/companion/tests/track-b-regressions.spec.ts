import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { AttentionArbiter } from '../src/attention-arbiter.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CrossSurfaceGrowthCoordinator } from '../src/cross-surface-growth.ts'
import {
  buildCrossSurfaceGrowthPrompt,
  collectCrossSurfaceGrowthMaterial,
  parseCrossSurfaceProposals,
} from '../src/cross-surface-growth-material.ts'
import { CompanionGenerationBridge, CompanionGenerationFailure } from '../src/generation.ts'
import { checkGrowthRetention } from '../src/growth-retention.ts'
import * as companion from '../src/index.ts'
import { CompanionLifeScheduler } from '../src/life-scheduler.ts'
import { extractExplicitOwnerPromise, inferPromiseDueAt } from '../src/owner-promise-extract.ts'
import { CompanionStore } from '../src/store.ts'
import { createChatRootAgent, executeSingleTool } from './fixtures/test-helpers.ts'

class StubAdapter extends LlmAdapter {
  override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '{}' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  closeAllCompanionCoreDbs()
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function localMs(year: number, month: number, day: number, hour = 12, minute = 0): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime()
}

function asOwnerUi(ctx: Context) {
  const sig = new AbortController().signal
  const principal: Principal = { kind: 'owner' }
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloCompanion', method: 'applyLife', args: {} },
    service: 'avenloCompanionUi',
    peer: { id: 'trackb-owner-peer' as PeerId, ctx, principal, interactions: 'none', signal: sig, dispose: async () => {} },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return ctx.extend({ invocation }).avenloCompanionUi
}

function tombstonePayload(text: string): string {
  const norm = text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '').replace(/[，。！？、；：,.!?;:]+$/u, '')
    .replace(/^(?:用户|我)/u, '')
  return JSON.stringify({ contentHash: createHash('sha256').update(norm, 'utf8').digest('hex'), shingleDigests: [] })
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('Timed out waiting for async condition')
}

describe('Track B L4 regressions: promises, evolution, diary budget/voice', () => {
  it('captures colloquial promises, scopes negation per clause, and resolves bare 这周/本周 to Sunday 21:00', () => {
    const positives = [
      '我明天把报告写完',
      '我今晚把代码改完',
      '我后天去复查',
      '这周一定把报告写完',
      '本周一定去复查',
      '今天一定去交材料',
      '周一一定去提交',
      '明天我一定把报告写完',
      '回头我一定帮你看',
      '星期三我一定去复查',
    ]
    for (const sample of positives) {
      expect(extractExplicitOwnerPromise(sample), `expected match: ${sample}`).toBe(sample)
    }

    expect(extractExplicitOwnerPromise('我答应你明天写完，不一定能早起')).toBe('我答应你明天写完')
    expect(extractExplicitOwnerPromise('我明天一定把报告写完；不敢保证准时睡')).toBe('我明天一定把报告写完')
    expect(extractExplicitOwnerPromise('我明天不一定把报告写完')).toBeNull()
    expect(extractExplicitOwnerPromise('上周一一定去交材料')).toBeNull()
    expect(extractExplicitOwnerPromise('别记这条，我答应你明天写完')).toBeNull()

    // 2026-11-11 is Wednesday -> Sunday is 2026-11-15
    const wedMorning = localMs(2026, 11, 11, 10, 0)
    const sunday21 = localMs(2026, 11, 15, 21, 0)
    expect(inferPromiseDueAt('这周把报告写完', wedMorning)).toBe(sunday21)
    expect(inferPromiseDueAt('这周一定早睡', wedMorning)).toBe(sunday21)
    expect(inferPromiseDueAt('这周一定把报告写完', wedMorning)).toBe(sunday21)
    expect(inferPromiseDueAt('本周整理完笔记', wedMorning)).toBe(sunday21)
    expect(inferPromiseDueAt('这礼拜去复查', wedMorning)).toBe(sunday21)
    expect(inferPromiseDueAt('本礼拜处理掉', wedMorning)).toBe(sunday21)
    expect(inferPromiseDueAt('这周四完成联调', wedMorning)).toBe(localMs(2026, 11, 12, 21, 0))
  })

  it('consumes avenlo/promise-fulfilled at runtime via AttentionArbiter.dispatchProactiveDelivery and honors silence/focus guards', async () => {
    const dir = await makeTempDir('avenlo-trackb-promise-consumer-')
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)
    await mountAgentLoopTestHarness(ctx)
    const rootAgent = await createChatRootAgent(ctx, SessionId('trackb-promise-root'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    const recorded = await ctx.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-trackb-1',
      callId: 'vc-trackb-1',
      text: '我答应你今晚把文档收尾',
      at: localMs(2026, 11, 11, 12, 0),
      source: 'avenlo-voice',
    }, sig)
    expect(recorded).toBe(true)
    const ov1 = ctx.avenloCompanion.lifeOverview?.('2026-11-11')
    const p1 = ov1?.promises[0]
    if (p1 === undefined) throw new Error('missing p1')

    // AI tool cannot settle promises; human owner UI fulfills cleanly without throwing even with no delivery channel
    const aiBlocked = await executeSingleTool(ctx, {
      name: 'avenlo_companion_life',
      callId: ToolCallId('tb-f1-ai'),
      arguments: { action: 'write', command: { kind: 'promise-status', id: p1.id, status: 'done' } },
      agent: rootAgent,
      signal: sig,
    })
    expect(aiBlocked.isError).toBe(true)
    const ownerUi = asOwnerUi(ctx)
    await ownerUi.applyLife({ kind: 'promise-status', id: p1.id, status: 'done' }, sig)

    // Register remote delivery channel and fulfill a second promise
    const delivered: { readonly eventKey: string; readonly category: string; readonly text: string }[] = []
    ctx.avenloAttentionArbiter.registerProactiveDeliveryChannel({
      id: 'stub-qq',
      routeAndDeliver: async (input) => {
        delivered.push({ eventKey: input.eventKey, category: input.category, text: input.text })
        return { delivered: true, surface: 'qq_owner_dm', eventKey: input.eventKey }
      },
    })
    await ctx.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-trackb-2',
      callId: 'vc-trackb-2',
      text: '我保证明天去复查',
      at: localMs(2026, 11, 11, 13, 0),
      source: 'avenlo-voice',
    }, sig)
    const ov2 = ctx.avenloCompanion.lifeOverview?.('2026-11-11')
    const p2 = ov2?.promises.find(p => p.callId === 'vc-trackb-2')
    if (p2 === undefined) throw new Error('missing p2')

    // L0_CODING_FLOW suppresses delivery while human UI fulfillment still succeeds
    ctx.avenloAttentionArbiter.updateFocusSignal({ explicitLevel: 'L0_CODING_FLOW' })
    await ownerUi.applyLife({ kind: 'promise-status', id: p2.id, status: 'done' }, sig)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(delivered).toHaveLength(0)

    // Exit L0_CODING_FLOW and fulfill p3 -> dispatches category='promise_fulfilled'
    ctx.avenloAttentionArbiter.updateFocusSignal({ explicitLevel: 'L2_IDLE_TRANSITION' })
    await ctx.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-trackb-3',
      callId: 'vc-trackb-3',
      text: '说好了这周把测试补全',
      at: localMs(2026, 11, 11, 14, 0),
      source: 'avenlo-voice',
    }, sig)
    const ov3 = ctx.avenloCompanion.lifeOverview?.('2026-11-11')
    const p3 = ov3?.promises.find(p => p.callId === 'vc-trackb-3')
    if (p3 === undefined) throw new Error('missing p3')
    await ownerUi.applyLife({ kind: 'promise-status', id: p3.id, status: 'done' }, sig)
    await waitFor(() => delivered.length === 1)
    expect(delivered[0]).toMatchObject({
      eventKey: `promise_fulfilled:${p3.id}`,
      category: 'promise_fulfilled',
    })
    expect(delivered[0]?.text).toContain('说好了这周把测试补全')
  })

  it('catches up queued >=30/30 auto-evolution when outcome.changed is false or silent exits, and surfaces deferral errors without resetting turn count', async () => {
    const dir = await makeTempDir('avenlo-trackb-autoevolve-')
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const store = await CompanionStore.open(dbPath)
    cleanups.push(async () => { store.dispose() })
    await store.setGrowthAutoEvolution(true, 10)
    await store.updateGrowthAutoEvolution(cur => ({ ...cur, growthTurnsSinceLastEvolve: 10 }))

    const now = localMs(2026, 11, 13, 18, 0)
    store.coreDb().withImmediateTx((db, prepare) => {
      db.exec('CREATE TABLE IF NOT EXISTS memory_cues (id TEXT PRIMARY KEY, session_id TEXT, created_at TEXT, payload_json TEXT);')
      prepare('INSERT INTO memory_cues VALUES (?, ?, ?, ?)').run(
        'vc-evo-1',
        'avenlo-pet:voice:root-1',
        new Date(now).toISOString(),
        JSON.stringify({ id: 'vc-evo-1', sessionId: 'avenlo-pet:voice:root-1', snippet: '语音聊到总结先给结论', at: now }),
      )
    })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new StubAdapter())
    ctx.reflect.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'mock', model: 'mock' }) })

    const arbiter = new AttentionArbiter({ now: () => now, isSilent: () => store.silent() })
    cleanups.push(() => { arbiter.dispose() })
    const lifetime = new AbortController()
    cleanups.push(() => { lifetime.abort() })
    const coord = new CrossSurfaceGrowthCoordinator(ctx, store, lifetime.signal, () => {}, { arbiter })
    cleanups.push(() => { coord.dispose() })

    // 1. Blocked by L0_CODING_FLOW -> does not evolve
    arbiter.updateFocusSignal({ explicitLevel: 'L0_CODING_FLOW', nowMs: now })
    let shouldFail = true
    vi.spyOn(ctx.llm, 'prepareCall').mockImplementation((async () => {
      if (shouldFail) throw new CompanionGenerationFailure('预算已满', 'DAILY_BUDGET_EXCEEDED')
      return {
        config: {},
        stream: () => (async function* () {
          yield { type: 'text-delta' as const, text: JSON.stringify({ traits: [{ text: '语音沟通后回复先给要点再补充细节', layer: 'trait', stream: 'trait' }], summary: '完成自动演化' }) }
          yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
        })(),
      }
    }) as never)
    await coord.syncQqTurnsAndMaybeAutoEvolve()
    expect(store.persona().growthTurnsSinceLastEvolve).toBe(10)

    // 2. Exit L0_CODING_FLOW with ZERO new turns (outcome.changed === false): fails, records summary & keeps count=10
    arbiter.updateFocusSignal({ explicitLevel: 'L2_IDLE_TRANSITION', nowMs: now })
    await coord.syncQqTurnsAndMaybeAutoEvolve()
    await waitFor(() => store.persona().growthLastEvolveSummary?.startsWith('自动跨端演化暂缓：') === true)
    expect(store.persona().growthTurnsSinceLastEvolve).toBe(10)
    expect(store.persona().growthLastEvolveSummary).toContain('预算已满')

    // 3. Clear failure cooldown & verify avenlo/silent-changed(false) catches up cleanly even with outcome.changed === false
    shouldFail = false
    Reflect.set(coord, 'autoFailureCooldownUntil', 0)
    ctx.emit('avenlo/silent-changed', false)
    await waitFor(() => store.persona().growthTurnsSinceLastEvolve === 0)
    expect(store.persona().growth.some(item => item.text === '语音沟通后回复先给要点再补充细节')).toBe(true)
  })

  it('allows companion-stance preference rules, blocks raw personal/medical facts, and reports filtered candidates honestly', async () => {
    // Companion adaptation referencing owner preference is allowed
    expect(() => { checkGrowthRetention([], '注意到主人平时喜欢先看结论，回复时先给总结') }).not.toThrow()
    expect(() => { checkGrowthRetention([], '用户忙的时候保持简短直接') }).not.toThrow()
    expect(() => { checkGrowthRetention([], '发现你通常偏好先看重点，沟通保持简洁直接') }).not.toThrow()

    // Raw facts, medical/allergy, age/residence, account remain strictly blocked
    for (const blocked of [
      '用户今年28岁住在上海',
      '主人对花生过敏',
      '注意到主人对花生过敏，回复时避开花生',
      '对方喜欢喝无糖冰美式',
      '用户今天生病了',
      '你的账号是alice',
    ]) {
      expect(() => { checkGrowthRetention([], blocked) }, `must reject: ${blocked}`).toThrow()
    }

    const dir = await makeTempDir('avenlo-trackb-filter-report-')
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const store = await CompanionStore.open(dbPath)
    cleanups.push(async () => { store.dispose() })
    const now = localMs(2026, 11, 13, 19, 0)
    store.coreDb().withImmediateTx((db, prepare) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS memory_cues (id TEXT PRIMARY KEY, session_id TEXT, created_at TEXT, payload_json TEXT);
        CREATE TABLE IF NOT EXISTS memory_tombstones (id TEXT PRIMARY KEY, payload_json TEXT);
      `)
      prepare('INSERT INTO memory_tombstones VALUES (?, ?)').run('tb-v', tombstonePayload('已遗忘的语音隐私'))
      const ins = prepare('INSERT INTO memory_cues VALUES (?, ?, ?, ?)')
      ins.run('v-ok', 'avenlo-pet:voice:root-full', new Date(now).toISOString(), JSON.stringify({
        id: 'v-ok', sessionId: 'avenlo-pet:voice:root-full', snippet: '<b>语音讨论</b>了先总结后展开', at: now,
      }))
      ins.run('v-tb', 'avenlo-pet:voice:root-full', new Date(now).toISOString(), JSON.stringify({
        id: 'v-tb', sessionId: 'avenlo-pet:voice:root-full', snippet: '已遗忘的语音隐私', at: now,
      }))
      ins.run('v-incog', 'avenlo-pet:voice:root-incog', new Date(now).toISOString(), JSON.stringify({
        id: 'v-incog', sessionId: 'avenlo-pet:voice:root-incog', snippet: '无痕语音绝不可进入成长', at: now,
      }))
      ins.run('v-sky', 'avenlo-pet:voice:avenlo-skydive-1', new Date(now).toISOString(), JSON.stringify({
        id: 'v-sky', sessionId: 'avenlo-pet:voice:avenlo-skydive-1', snippet: '帮我点右上角关闭按钮', at: now,
      }))
    })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new StubAdapter())
    ctx.reflect.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'mock', model: 'mock' }) })
    ctx.reflect.provide('avenloMemoryContext', { getSessionLens: (sid: string) => (sid === 'root-incog' ? 'incognito' : 'full') })

    const sig = new AbortController().signal
    const material = await collectCrossSurfaceGrowthMaterial(ctx, store, new Map(), sig, now)
    expect(material.voiceCues).toHaveLength(1)
    expect(material.voiceCues[0]).toContain('语音讨论 了先总结后展开')
    expect(material.voiceCues[0]).not.toContain('<b>')
    expect(buildCrossSurfaceGrowthPrompt(store, material)).toContain('近期实时语音通话互动摘录')

    const parsed = parseCrossSurfaceProposals({
      traits: [
        { text: '用户今年28岁住在上海' },
        { text: 'api_key=sk-secretvalue1234567890' },
      ],
    }, material)
    expect(parsed.proposals).toHaveLength(0)
    expect(parsed.filteredCount).toBe(2)
    expect(parsed.filteredReasons.join(';')).not.toContain('sk-secretvalue')

    const lifetime = new AbortController()
    cleanups.push(() => { lifetime.abort() })
    const coord = new CrossSurfaceGrowthCoordinator(ctx, store, lifetime.signal, () => {})
    cleanups.push(() => { coord.dispose() })
    vi.spyOn(ctx.llm, 'prepareCall').mockImplementation((async () => ({
      config: {},
      stream: () => (async function* () {
        yield {
          type: 'text-delta' as const,
          text: JSON.stringify({
            traits: [{ text: '用户今年28岁住在上海' }, { text: '主人对花生过敏' }],
          }),
        }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      })(),
    })) as never)
    const evoResult = await coord.evolveGlobal(sig)
    expect(evoResult.added).toBe(0)
    expect(evoResult.notRetained).toBe(2)
    expect(store.persona().growthLastEvolveSummary).toContain('2 条候选被保留策略过滤')
    expect(store.persona().growthLastEvolveSummary).not.toContain('暂无需新增成长特征')
  })

  it('raises default background token budget to 24_000 and continues to diary/dream when non-critical slots hit DAILY_BUDGET_EXCEEDED', async () => {
    const defaultArbiter = new AttentionArbiter()
    expect(defaultArbiter.getBackgroundLlmBudget().maxTokens).toBe(24_000)
    defaultArbiter.dispose()

    const dir = await makeTempDir('avenlo-trackb-budget-')
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    cleanups.push(async () => { store.dispose() })
    const sig = new AbortController().signal
    await store.applyLife(
      {
        kind: 'settings',
        settings: {
          autoScheduleEnabled: true,
          scheduleEnabled: true,
          dayplanEnabled: true,
          dayplanHour: 8,
          diaryEnabled: true,
          diaryHour: 21,
          reviewEnabled: false,
        },
      },
      { human: true },
      sig,
    )

    // Seed a prior diary so active-user schedule evolution is due alongside dayplan and diary.
    await store.applyLife(
      { kind: 'diary', date: '2026-11-19', text: '前一天互动记录', moodLabel: '平静' },
      { human: true },
      sig,
    )

    const evening = localMs(2026, 11, 20, 22, 0)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new StubAdapter())
    ctx.reflect.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'mock', model: 'mock' }) })

    const arbiter = new AttentionArbiter({ now: () => evening, isSilent: () => store.silent() })
    cleanups.push(() => { arbiter.dispose() })
    const lifetime = new AbortController()
    cleanups.push(() => { lifetime.abort() })
    const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
    const scheduler = new CompanionLifeScheduler(ctx, store, bridge, lifetime.signal, undefined, { arbiter })
    cleanups.push(async () => { await scheduler.dispose(); bridge.dispose() })

    const attempted: string[] = []
    vi.spyOn(bridge, 'generateSilently').mockImplementation(async (kind) => {
      attempted.push(kind)
      if (kind === 'schedule' || kind === 'dayplan') {
        throw new CompanionGenerationFailure('non-critical cap', 'DAILY_BUDGET_EXCEEDED')
      }
      return { ok: true, command: { kind: 'diary', date: '2026-11-20', text: '预算保护后的晚间日记', moodLabel: '安心' } }
    })

    await scheduler.runSilentBackgroundCheck(evening)
    expect(attempted).toEqual(['schedule', 'dayplan', 'diary'])
    expect(scheduler.status(evening).lastSkipReason).toBe('completed')
    expect(scheduler.status(evening).lastDiaryDate).toBe('2026-11-20')

    // Reserve check: with 20_500/24_000 used (3_500 left < 4_000), schedule defers proactively so diary keeps its reserved quota
    const nextDay = localMs(2026, 11, 21, 22, 0)
    const arbiter2 = new AttentionArbiter({ now: () => nextDay, isSilent: () => store.silent() })
    cleanups.push(() => { arbiter2.dispose() })
    arbiter2.recordBackgroundLlmUsage(20_500, nextDay)
    const scheduler2 = new CompanionLifeScheduler(ctx, store, bridge, lifetime.signal, undefined, { arbiter: arbiter2 })
    cleanups.push(async () => { await scheduler2.dispose() })
    attempted.length = 0
    await scheduler2.runSilentBackgroundCheck(nextDay)
    expect(attempted).toEqual(['diary'])
  })

  it('tracks concurrent activeChatTurns per session so one turn/end does not clear L1_ACTIVE_CHAT prematurely', async () => {
    const dir = await makeTempDir('avenlo-concurrent-chat-turns-')
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)
    await mountAgentLoopTestHarness(ctx)
    const agentA = await createChatRootAgent(ctx, SessionId('chat-turn-a'), { provider: 'mock', model: 'mock' })
    const agentB = await createChatRootAgent(ctx, SessionId('chat-turn-b'), { provider: 'mock', model: 'mock' })

    const t0 = Date.now()
    const checkAt = t0 + 10 * 60_000
    const focusSpy = vi.spyOn(ctx.avenloAttentionArbiter, 'updateFocusSignal')
    ctx.avenloAttentionArbiter.updateFocusSignal({ explicitLevel: null, nowMs: t0 })
    agentA.session.append('turn/start', { turn: 1 })
    agentB.session.append('turn/start', { turn: 1 })
    expect(ctx.avenloAttentionArbiter.getFocusLevel(checkAt)).toBe('L1_ACTIVE_CHAT')

    // Ending session A must keep L1_ACTIVE_CHAT active while session B is still mid-turn.
    focusSpy.mockClear()
    agentA.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(focusSpy).toHaveBeenCalledWith(expect.objectContaining({ activeChatTurn: true }))
    expect(ctx.avenloAttentionArbiter.getFocusLevel(checkAt)).toBe('L1_ACTIVE_CHAT')

    // Ending session B clears L1_ACTIVE_CHAT cleanly.
    focusSpy.mockClear()
    agentB.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(focusSpy).toHaveBeenCalledWith(expect.objectContaining({ activeChatTurn: false }))
    expect(ctx.avenloAttentionArbiter.getFocusLevel(checkAt)).not.toBe('L1_ACTIVE_CHAT')
  })
})
