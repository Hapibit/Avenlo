/** 搭子核心领域 6 项根因修复回归测试：日记倒序与英雄快照、调度遥测、个人待办回退 RPC、氛围持久化、PersonaTree/节律 RPC、去伪周期与表达 styleCues。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { AttentionArbiter } from '../src/attention-arbiter.ts'
import { builtinBodyState, projectBodyState } from '../src/body-state.ts'
import { renderExpressionContext } from '../src/context.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CompanionGenerationBridge, CompanionGenerationFailure } from '../src/generation.ts'
import * as companion from '../src/index.ts'
import { reconcileStartupMemoryEvidence } from '../src/index-runtime-helpers.ts'
import {
  buildExpressionSemanticFingerprint,
  CompanionContextCache,
  DEFAULT_AMBIENT_FREEZE_WINDOW_MS,
  type ExpressionFingerprintInput,
} from '../src/kv-cache-shield.ts'
import { CompanionLifeScheduler } from '../src/life-scheduler.ts'
import { HomeLifeStore } from '../src/life-store.ts'
import { createMood, styleOf } from '../src/model.ts'
import { CompanionStore } from '../src/store.ts'
import { defaultPersona } from '../src/store-persistence.ts'
import { UserRhythmStore } from '../src/user-rhythm-store.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'companion-core-guest': { readonly kind: 'companion-core-guest' }
  }
}

const cleanups: (() => Promise<void>)[] = []
const sig = (): AbortSignal => new AbortController().signal

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  closeAllCompanionCoreDbs()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

async function makeTempDir(prefix = 'avenlo-companion-core-fixes-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeAllCompanionCoreDbs()
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function asPrincipal(ctx: Context, principal: Principal) {
  const signal = sig()
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloCompanion', method: 'getLifeHeroSnapshot', args: {} },
    service: 'avenloCompanionUi',
    peer: {
      id: 'companion-core-peer' as PeerId,
      ctx,
      principal,
      interactions: 'none',
      signal,
      dispose: async () => {},
    },
    signal,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return ctx.extend({ invocation }).avenloCompanionUi
}

class DiaryJsonAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  nextText = JSON.stringify({ text: '今晚完成了全部核心模块的收口。', moodLabel: '笃定' })
  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: this.nextText } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('companion-core root-cause fixes', () => {
  it('1a. keeps diary entries newest-first (date DESC, created_at DESC) in memory, SQLite reopen, diaryLimit, and diary-edit', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const nowSpy = vi.spyOn(Date, 'now')
    const store = await HomeLifeStore.open(dbPath)
    const owner = { human: true }

    nowSpy.mockReturnValue(1_000)
    await store.apply({ kind: 'diary', date: '2026-11-10', text: '旧日记-10', moodLabel: '平静' }, owner, sig())
    nowSpy.mockReturnValue(2_000)
    await store.apply({ kind: 'diary', date: '2026-11-12', text: '早一点-12', moodLabel: '平静' }, owner, sig())
    nowSpy.mockReturnValue(3_000)
    await store.apply({ kind: 'diary', date: '2026-11-11', text: '补记-11', moodLabel: '明朗' }, owner, sig())
    nowSpy.mockReturnValue(4_000)
    await store.apply({ kind: 'diary', date: '2026-11-12', text: '最新-12', moodLabel: '开心' }, owner, sig())

    const expectedOrder = ['最新-12', '早一点-12', '补记-11', '旧日记-10']
    expect(store.overview('2026-11-12').diary.map(d => d.text)).toEqual(expectedOrder)
    expect(store.overview('2026-11-12', { diaryLimit: 2 }).diary.map(d => d.text)).toEqual(['最新-12', '早一点-12'])

    const reopened = await HomeLifeStore.open(dbPath)
    expect(reopened.overview('2026-11-12').diary.map(d => d.text)).toEqual(expectedOrder)
    expect(reopened.overview('2026-11-12', { diaryLimit: 2 }).diary.map(d => d.text)).toEqual(['最新-12', '早一点-12'])

    // Editing the oldest diary to a newer date promotes it to index 0 immediately and across reopen
    const oldest = reopened.overview('2026-11-12').diary[3]!
    await reopened.apply({
      kind: 'diary-edit',
      id: oldest.id,
      date: '2026-11-15',
      text: '改期到15日',
      expectedText: oldest.text,
      expectedDate: oldest.date,
      expectedMoodLabel: oldest.moodLabel,
    }, owner, sig())
    expect(reopened.overview('2026-11-15').diary[0]?.text).toBe('改期到15日')
    const reopenedAfterEdit = await HomeLifeStore.open(dbPath)
    expect(reopenedAfterEdit.overview('2026-11-15').diary[0]?.text).toBe('改期到15日')
  })

  it('1b. exposes honest CompanionLifeScheduler.status() telemetry and enriches getLifeHeroSnapshot with latestDiary, diaryCount, and lifeSchedulerStatus', async () => {
    const baseNow = new Date(2026, 10, 20, 23, 10, 0).getTime()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow)
    const dir = await makeTempDir()
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    const adapter = new DiaryJsonAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const rootAgent = await loop.create(SessionId('sched-telemetry-root'), { provider: 'mock', model: 'mock' })

    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    cleanups.push(async () => { store.dispose() })
    await store.applyLife(
      { kind: 'settings', settings: { scheduleEnabled: false, dayplanEnabled: false, reviewEnabled: false, diaryEnabled: true, diaryHour: 23 } },
      { human: true },
      sig(),
    )

    const arbiter = new AttentionArbiter({
      now: () => Date.now(),
      isSilent: () => store.silent(),
      readProactivity: () => store.proactivity(),
    })
    cleanups.push(async () => { arbiter.dispose() })

    const lifetime = new AbortController()
    const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
    const scheduler = new CompanionLifeScheduler(ctx, store, bridge, lifetime.signal, undefined, { arbiter })
    store.setLifeSchedulerStatusReader(ts => scheduler.status(ts))
    cleanups.push(async () => {
      await scheduler.dispose()
      bridge.dispose()
    })

    // Cold startup grace period
    const graceStatus = scheduler.status(baseNow)
    expect(graceStatus.autoEnabled).toBe(true)
    expect(graceStatus.lastRunAt).toBeNull()
    expect(graceStatus.lastSkipReason).toBe('startup_grace')
    expect(graceStatus.nextWakeupAt).toBeGreaterThan(baseNow)

    // Disabled state
    await store.applyLife({ kind: 'settings', settings: { autoScheduleEnabled: false } }, { human: true }, sig())
    expect(scheduler.status(baseNow)).toMatchObject({ autoEnabled: false, lastSkipReason: 'disabled', nextWakeupAt: null })
    await store.applyLife({ kind: 'settings', settings: { autoScheduleEnabled: true } }, { human: true }, sig())

    // Silent mode
    await store.setSilent(true, sig())
    expect(scheduler.status(baseNow)).toMatchObject({ lastSkipReason: 'silent_mode', nextWakeupAt: null })
    await store.setSilent(false, sig())

    // L0 coding flow focus
    arbiter.updateFocusSignal({ desktopCategory: 'coding', continuousMinutes: 10, idleMs: 0 })
    expect(scheduler.status(baseNow).lastSkipReason).toBe('l0_focus')
    await scheduler.runSilentBackgroundCheck(baseNow)
    expect(scheduler.status(baseNow)).toMatchObject({ lastRunAt: baseNow, lastSkipReason: 'l0_focus' })
    arbiter.updateFocusSignal({ desktopCategory: 'browser', continuousMinutes: 1, idleMs: 0 })

    // DND focus
    arbiter.updateFocusSignal({ desktopCategory: 'dnd', desktopPaused: true, pauseReason: 'dnd-fullscreen', continuousMinutes: 5 })
    expect(scheduler.status(baseNow).lastSkipReason).toBe('dnd')
    arbiter.updateFocusSignal({ desktopCategory: 'browser', desktopPaused: false, pauseReason: null, continuousMinutes: 1 })

    // Model error & daily budget exhaustion telemetry paths
    const errTime = baseNow + 2 * 60_000
    nowSpy.mockReturnValue(errTime)
    const genSpy = vi.spyOn(bridge, 'generateSilently')
    genSpy.mockRejectedValueOnce(new Error('provider 503 overloaded'))
    await scheduler.runSilentBackgroundCheck(errTime)
    expect(scheduler.status(errTime)).toMatchObject({
      lastRunAt: errTime,
      lastSkipReason: 'model_error',
      lastError: 'provider 503 overloaded',
    })

    const budgetTime = errTime + 6 * 60_000
    nowSpy.mockReturnValue(budgetTime)
    genSpy.mockRejectedValueOnce(new CompanionGenerationFailure('今日静默生成预算已用尽', 'DAILY_BUDGET_EXCEEDED'))
    await scheduler.runSilentBackgroundCheck(budgetTime)
    expect(scheduler.status(budgetTime)).toMatchObject({
      lastRunAt: budgetTime,
      lastSkipReason: 'budget_exhausted',
      lastError: '今日静默生成预算已用尽',
    })
    genSpy.mockRestore()

    // Successful diary generation clears error and records completed + lastDiaryDate
    const okTime = budgetTime + 2 * 60_000
    nowSpy.mockReturnValue(okTime)
    await scheduler.sync()
    await scheduler.runSilentBackgroundCheck(okTime)
    expect(scheduler.status(okTime).lastSkipReason).toBe('completed')
    expect(scheduler.status(okTime).lastDiaryDate).toBe('2026-11-20')
    expect(scheduler.status(okTime).lastError).toBeNull()

    // Second check same evening -> already_ran_today
    const later = okTime + 2 * 60_000
    nowSpy.mockReturnValue(later)
    await scheduler.runSilentBackgroundCheck(later)
    expect(scheduler.status(later).lastSkipReason).toBe('already_ran_today')

    // Hero snapshot exposes latestDiary, diaryCount, and lifeSchedulerStatus
    const hero = store.lifeHeroSnapshot(rootAgent.session.id, later)
    expect(hero.diaryCount).toBe(1)
    expect(hero.latestDiary).toMatchObject({
      date: '2026-11-20',
      moodLabel: '笃定',
      snippet: '今晚完成了全部核心模块的收口。',
    })
    expect(hero.lifeSchedulerStatus).toMatchObject({
      autoEnabled: true,
      lastDiaryDate: '2026-11-20',
      lastSkipReason: 'already_ran_today',
      lastError: null,
    })
  })

  it('2. exposes personal todo @Remote RPCs backed by SQLite commitments fallback when avenloPetTodos is absent and delegates when mounted', async () => {
    const home = await makeTempDir('avenlo-todo-rpc-')
    vi.stubEnv('DSH_HOME', home)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)

    const owner = asPrincipal(ctx, { kind: 'owner' })
    const guest = asPrincipal(ctx, { kind: 'companion-core-guest' })
    const updatedKinds: string[] = []
    ctx.on('avenlo/companion-updated', (detail) => { updatedKinds.push(detail.kind) })

    // Non-owner fails closed on all 5 RPCs
    await expect(guest.listPersonalTodos(sig())).rejects.toThrow(/仅拥有者|owner/u)
    await expect(guest.addPersonalTodo({ text: '越权' }, sig())).rejects.toThrow(/仅拥有者|owner/u)

    // Without avenloPetTodos mounted, operates directly on avenlo-core.sqlite commitments
    expect(await owner.listPersonalTodos(sig())).toEqual([])
    const due = Date.UTC(2026, 11, 1, 9, 0, 0)
    const created = await owner.addPersonalTodo({ text: '整理季度复盘', dueAt: due }, sig())
    expect(created).toMatchObject({ text: '整理季度复盘', dueAt: due, done: false })
    expect(updatedKinds).toContain('life')

    // Optimistic version conflict rejects cleanly
    await expect(owner.updatePersonalTodo(created.id, { text: '冲突更新' }, created.updatedAt - 1, sig())).rejects.toThrow(/conflict/u)

    const updated = await owner.updatePersonalTodo(created.id, { text: '整理 Q4 复盘', dueAt: null }, created.updatedAt, sig())
    expect(updated).toMatchObject({ id: created.id, text: '整理 Q4 复盘', dueAt: null, done: false })

    const toggled = await owner.togglePersonalTodo(updated.id, true, updated.updatedAt, sig())
    expect(toggled.done).toBe(true)

    const listed = await owner.listPersonalTodos(sig())
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({ id: created.id, text: '整理 Q4 复盘', done: true })

    const removedCount = await owner.removePersonalTodo(toggled.id, toggled.updatedAt, sig())
    expect(removedCount).toBe(1)
    expect(await owner.listPersonalTodos(sig())).toEqual([])

    // Verify delegation when avenloPetTodos IS mounted
    const delegateCalls: string[] = []
    const petTodoItem = { id: 'pet-1', text: '桌宠代办', dueAt: null, done: false, createdAt: 100, updatedAt: 100 }
    Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloPetTodos', {
      list: async () => { delegateCalls.push('list'); return [petTodoItem] },
      create: async (input: { text: string; dueAt: number | null }) => {
        delegateCalls.push('create')
        return { ...petTodoItem, text: input.text, dueAt: input.dueAt }
      },
      update: async (_id: string, patch: { done?: boolean }) => {
        delegateCalls.push('update')
        return { ...petTodoItem, done: patch.done ?? false, updatedAt: 101 }
      },
      remove: async () => { delegateCalls.push('remove'); return 1 },
    }])

    expect((await owner.listPersonalTodos(sig()))[0]?.id).toBe('pet-1')
    await owner.addPersonalTodo({ text: '委派新增', dueAt: null }, sig())
    await owner.togglePersonalTodo('pet-1', true, 100, sig())
    await owner.removePersonalTodo('pet-1', 101, sig())
    expect(delegateCalls).toEqual(['list', 'create', 'update', 'remove'])
  })

  it('3. persists vibePreset & defaultPosture across restarts and clears/broadcasts vibe on explicit proactivity update', async () => {
    const home = await makeTempDir('avenlo-vibe-persist-')
    vi.stubEnv('DSH_HOME', home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')

    // 1. Direct CompanionStore persistence check across reopen
    const store1 = await CompanionStore.open(dbPath)
    await store1.setVibePreset('quiet-companion', sig())
    expect(store1.currentVibePreset()).toBe('quiet-companion')
    expect(store1.proactivity()).toBe(25)
    store1.dispose()

    const store2 = await CompanionStore.open(dbPath)
    expect(store2.currentVibePreset()).toBe('quiet-companion')
    expect(store2.proactivity()).toBe(25)
    expect(store2.lifeHeroSnapshot().vibePreset).toBe('quiet-companion')
    const sid = SessionId('vibe-restart-root')
    await store2.attachSession(sid)
    expect(store2.postureFor(sid)?.label).toBe('轻声陪学')

    // Editing unrelated persona fields keeps persisted vibePreset intact
    await store2.updatePersona({ name: '轻声小鱼' }, sig())
    expect(store2.currentVibePreset()).toBe('quiet-companion')
    expect(store2.proactivity()).toBe(25)

    // Explicit proactivity update reconciles & clears vibePreset + defaultPosture + DB state
    await store2.updatePersona({ style: { proactivity: 68 } }, sig())
    expect(store2.currentVibePreset()).toBeUndefined()
    expect(store2.proactivity()).toBe(68)
    expect(store2.lifeHeroSnapshot().vibePreset).toBe('normal-buddy')
    expect(store2.postureFor(sid)?.label).toBe('自然')
    store2.dispose()

    const store3 = await CompanionStore.open(dbPath)
    expect(store3.currentVibePreset()).toBeUndefined()
    expect(store3.proactivity()).toBe(68)
    store3.dispose()

    // 2. Runtime Remote savePersona broadcasts both 'persona' and 'vibe' when proactivity clears an active preset
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)
    const owner = asPrincipal(ctx, { kind: 'owner' })
    const events: string[] = []
    ctx.on('avenlo/companion-updated', (detail) => { events.push(detail.kind) })

    await owner.setVibePreset('chatty-clingy', sig())
    expect((await owner.getLifeHeroSnapshot(undefined, sig())).vibePreset).toBe('chatty-clingy')
    events.length = 0

    const before = owner.persona(sig())
    await owner.savePersona(
      { style: { proactivity: 40 } },
      { name: before.name, description: before.description, style: before.style },
      sig(),
    )
    expect(ctx.avenloCompanion.proactivity()).toBe(40)
    expect((await owner.getLifeHeroSnapshot(undefined, sig())).vibePreset).toBe('normal-buddy')
    expect(events).toEqual(['persona', 'vibe'])
  })

  it('4. exposes getPersonaTree, resolveGrowthReview (confirm & remove), getUserRhythmSummary, and clearUserRhythm RPCs', async () => {
    const home = await makeTempDir('avenlo-tree-rhythm-rpc-')
    vi.stubEnv('DSH_HOME', home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')

    // Seed PersonaTree nodes & 7-day L0 rhythm samples before booting plugin
    const seedStore = await CompanionStore.open(dbPath)
    const parent = await seedStore.addGrowth({
      text: '偏好先看整体架构再下钻细节',
      source: 'test-seed',
      layer: 'trait',
      stream: 'subjective_insight',
      evidenceMemoryIds: ['mem-1'],
    })
    const child = await seedStore.addGrowth({
      text: '每次复盘架构时都会画出数据流',
      source: 'test-seed',
      layer: 'evidence',
      stream: 'subjective_insight',
      parentId: parent.id,
      evidenceMemoryIds: ['mem-2'],
    })
    await seedStore.reconcileMemoryChange({ kind: 'correct', affectedIds: ['mem-1'] })
    await seedStore.reconcileMemoryChange({ kind: 'forget', affectedIds: ['mem-2'] })
    seedStore.dispose()

    const fixedNow = new Date(2026, 10, 20, 15, 0, 0).getTime()
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow)
    const seedRhythm = await UserRhythmStore.open(dbPath, { now: () => fixedNow })
    for (const dayOffset of [1, 2]) {
      for (const hour of [9, 10, 11]) {
        const ts = new Date(2026, 10, 20 - dayOffset, hour, 0, 0).getTime()
        seedRhythm.recordPulseSample({ enabled: true, paused: false, category: 'coding', sampledAt: ts }, ts)
        seedRhythm.recordPulseSample({ enabled: true, paused: false, category: 'coding', sampledAt: ts + 60_000 }, ts + 60_000)
        seedRhythm.recordPulseSample({ enabled: true, paused: false, category: 'coding', sampledAt: ts + 120_000 }, ts + 120_000)
      }
    }
    await seedRhythm.flush()
    await seedRhythm.dispose()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)
    const owner = asPrincipal(ctx, { kind: 'owner' })
    const guest = asPrincipal(ctx, { kind: 'companion-core-guest' })

    expect(() => guest.getPersonaTree(sig())).toThrow(/仅拥有者|owner/u)
    expect(() => guest.getUserRhythmSummary(sig())).toThrow(/仅拥有者|owner/u)

    // 1. PersonaTree reflects needs_review & demoted counts
    const tree = owner.getPersonaTree(sig())
    expect(tree.needsReviewCount).toBe(1)
    expect(tree.demotedCount).toBe(1)
    expect(tree.roots.some(r => r.trait.id === parent.id)).toBe(true)

    // Confirm clears needs_review + invalidatedEvidenceIds
    const confirmed = await owner.resolveGrowthReview(parent.id, 'confirm', sig())
    expect(confirmed.tree.needsReviewCount).toBe(0)
    const confirmedParent = confirmed.persona.growth.find(g => g.id === parent.id)
    expect(confirmedParent?.evidenceStatus).toBe('grounded')
    expect(confirmedParent?.invalidatedEvidenceIds).toBeUndefined()

    // Remove deletes demoted node
    const removed = await owner.resolveGrowthReview(child.id, 'remove', sig())
    expect(removed.tree.demotedCount).toBe(0)
    expect(removed.persona.growth.some(g => g.id === child.id)).toBe(false)

    // 2. User rhythm summary exposes 7-day pattern and clearUserRhythm wipes both memory + SQLite
    const summary = owner.getUserRhythmSummary(sig())
    expect(summary.hasSummary).toBe(true)
    expect(summary.recordedDays).toBe(2)
    expect(summary.peakFocusHours).toEqual([9, 10, 11])
    expect(summary.pacingHint).toBeTruthy()

    const cleared = await owner.clearUserRhythm(sig())
    expect(cleared).toEqual({ cleared: true, removedDays: 2 })
    expect(owner.getUserRhythmSummary(sig())).toMatchObject({ hasSummary: false, recordedDays: 0, pacingHint: null })

    // Verify SQLite table is actually empty after reopen
    const reopenedRhythm = await UserRhythmStore.open(dbPath, { now: () => fixedNow })
    expect(reopenedRhythm.getSummaryForUi(fixedNow)).toMatchObject({ hasSummary: false, recordedDays: 0 })
    await reopenedRhythm.dispose()
  })

  it('5. decouples default menstrual cycle (cycleStart === "") while keeping bodyOverview & comfort/annoy/calm interactions healthy', async () => {
    const dir = await makeTempDir('avenlo-no-fake-cycle-')
    const now = new Date(2026, 10, 15, 11, 0, 0).getTime()
    vi.spyOn(Date, 'now').mockReturnValue(now)

    const built = builtinBodyState(now)
    expect(built.config.cycleStart).toBe('')
    expect(built.config.alwaysPrompt).not.toContain('周期感受')
    const projected = projectBodyState(built, '2026-11', '2026-11-15', { hunger: 0.3, thirst: 0.2, sleepiness: 0.2 }, now)
    expect(projected.phase).toBeNull()
    expect(projected.forecast).toBeNull()
    expect(projected.hormones).toBeNull()
    expect(projected.symptoms).toEqual([])

    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    cleanups.push(async () => { store.dispose() })
    const overview = store.bodyOverview('2026-11', '2026-11-15', now)
    expect(overview.config.cycleStart).toBe('')
    expect(overview.phase).toBeNull()
    expect(overview.forecast).toBeNull()

    // comfort / annoy / calm work cleanly without cycleStart
    const annoyRes = await store.actBody('annoy', '2026-11-15', sig())
    expect(annoyRes.action).toBe('annoy')
    expect(store.bodyOverview('2026-11', '2026-11-15', now).phase).toBeNull()

    const comfortRes = await store.actBody('comfort', '2026-11-15', sig())
    expect(comfortRes.action).toBe('comfort')
    expect(comfortRes.intimacyDelta).toBe(2)

    const calmRes = await store.actBody('calm', '2026-11-15', sig())
    expect(calmRes.action).toBe('calm')
    expect(store.bodyOverview('2026-11', '2026-11-15', now).phase).toBeNull()
  })

  it('6. wires swearLevel, swearWords, filler, and selfMock into expression styleCues & semantic fingerprint while preserving default-empty baseline', async () => {
    const built = defaultPersona(3)
    const now = new Date(2026, 10, 23, 10, 30, 0).getTime()

    // Untouched baselines remain strictly empty
    expect(renderExpressionContext({
      silent: false,
      proactivity: 50,
      mood: createMood(now),
      persona: { style: built.style },
    })).toBe('')
    expect(renderExpressionContext({
      silent: false,
      proactivity: 50,
      persona: { style: styleOf({}) },
    })).toBe('')

    // Disabling filler or selfMock on defaultPersona emits concrete styleCues
    const noFiller = renderExpressionContext({
      silent: false,
      proactivity: 50,
      mood: createMood(now),
      persona: { style: { ...built.style, filler: false } },
    })
    expect(noFiller).toContain('禁用多余语气词')

    const noSelfMock = renderExpressionContext({
      silent: false,
      proactivity: 50,
      mood: createMood(now),
      persona: { style: { ...built.style, selfMock: false } },
    })
    expect(noSelfMock).toContain('不做自嘲')

    // Enabling filler / selfMock on styleOf({}) emits positive cues
    expect(renderExpressionContext({
      silent: false,
      proactivity: 50,
      persona: { style: { ...styleOf({}), filler: true } },
    })).toContain('自然语气词')
    expect(renderExpressionContext({
      silent: false,
      proactivity: 50,
      persona: { style: { ...styleOf({}), selfMock: true } },
    })).toContain('适度自嘲')

    // swearLevel light / mid / custom (with credential sanitization)
    expect(renderExpressionContext({
      silent: false,
      proactivity: 50,
      persona: { style: { ...built.style, swearLevel: 'light' } },
    })).toContain('轻度口语感叹')
    expect(renderExpressionContext({
      silent: false,
      proactivity: 50,
      persona: { style: { ...built.style, swearLevel: 'mid' } },
    })).toContain('随性直率吐槽')

    const customSwear = renderExpressionContext({
      silent: false,
      proactivity: 50,
      persona: { style: { ...built.style, swearLevel: 'custom', swearWords: ['离谱', 'sk-secret12345678901234567890', '啧'] } },
    })
    expect(customSwear).toContain('自定吐槽词表')
    expect(customSwear).toContain('「离谱」')
    expect(customSwear).toContain('「啧」')
    expect(customSwear).not.toContain('sk-secret')

    // Fingerprint invalidates immediately inside freeze window for swearLevel / swearWords / filler / selfMock
    const cache = new CompanionContextCache({ freezeWindowMs: DEFAULT_AMBIENT_FREEZE_WINDOW_MS })
    const baseFp: ExpressionFingerprintInput = {
      personaRevision: 1,
      silent: false,
      playfulness: 50,
      proactivity: 50,
      swearLevel: 'off',
      swearWords: [],
      filler: true,
      selfMock: true,
    }
    cache.getOrRenderExpression('style-fp', buildExpressionSemanticFingerprint(baseFp), now, () => 'v0')
    for (const [label, patch] of [
      ['swearLevel', { swearLevel: 'light' as const }],
      ['customSwear', { swearLevel: 'custom' as const, swearWords: ['啧'] }],
      ['filler', { filler: false }],
      ['selfMock', { selfMock: false }],
    ] as const) {
      const res = cache.getOrRenderExpression('style-fp', buildExpressionSemanticFingerprint({ ...baseFp, ...patch }), now + 1_000, () => label)
      expect(res.hit).toBe(false)
      expect(res.reason).toBe('urgent-change')
    }

    // End-to-end CompanionStore.expressionSnapshotInputs forwards all 4 fields
    const dir = await makeTempDir('avenlo-style-cues-store-')
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    cleanups.push(async () => { store.dispose() })
    await store.updatePersona({ style: { swearLevel: 'custom', swearWords: ['好家伙'], filler: false, selfMock: false } }, sig())
    const inputs = store.expressionSnapshotInputs(SessionId('style-s1'), now)
    expect(inputs.snapshot.persona.style).toMatchObject({
      swearLevel: 'custom',
      swearWords: ['好家伙'],
      filler: false,
      selfMock: false,
    })
    const rendered = renderExpressionContext(inputs.snapshot)
    expect(rendered).toContain('「好家伙」')
    expect(rendered).toContain('禁用多余语气词')
    expect(rendered).toContain('不做自嘲')
  })

  it('R1 (P1 #1). passes the 4 newest diaries in chronological order to silent diary generation prompt', async () => {
    const dir = await makeTempDir('avenlo-silent-recent-diaries-')
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    const adapter = new DiaryJsonAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const rootAgent = await loop.create(SessionId('recent-diaries-root'), { provider: 'mock', model: 'mock' })

    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    cleanups.push(async () => { store.dispose() })
    const nowSpy = vi.spyOn(Date, 'now')
    const entries = [
      ['2026-11-11', 'Day1-最早第一篇'],
      ['2026-11-12', 'Day2-最早第二篇'],
      ['2026-11-13', 'Day3-近四篇之一'],
      ['2026-11-14', 'Day4-近四篇之二'],
      ['2026-11-15', 'Day5-近四篇之三'],
      ['2026-11-16', 'Day6-最新一篇'],
    ] as const
    for (const [idx, [date, text]] of entries.entries()) {
      nowSpy.mockReturnValue(10_000 + idx * 1_000)
      await store.applyLife({ kind: 'diary', date, text, moodLabel: '平稳' }, { human: true }, sig())
    }
    nowSpy.mockReturnValue(new Date(2026, 10, 17, 23, 5, 0).getTime())

    const lifetime = new AbortController()
    const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
    cleanups.push(async () => { bridge.dispose() })

    await bridge.generateSilently('diary', '2026-11-17', sig(), { preferredAgent: rootAgent })
    expect(adapter.requests).toHaveLength(1)
    const promptText = adapter.requests[0]!.messages
      .flatMap(msg => (msg.role === 'user' ? msg.content : []))
      .map(part => (part.type === 'text' ? part.text : ''))
      .join('\n')
    expect(promptText).not.toContain('Day1-最早第一篇')
    expect(promptText).not.toContain('Day2-最早第二篇')
    const idx3 = promptText.indexOf('Day3-近四篇之一')
    const idx4 = promptText.indexOf('Day4-近四篇之二')
    const idx5 = promptText.indexOf('Day5-近四篇之三')
    const idx6 = promptText.indexOf('Day6-最新一篇')
    expect(idx3).toBeGreaterThan(-1)
    expect(idx4).toBeGreaterThan(idx3)
    expect(idx5).toBeGreaterThan(idx4)
    expect(idx6).toBeGreaterThan(idx5)
  })

  it('R2 (P1 #2). clears stale live-guard/day skip telemetry on guard recovery, sync(), midnight rollover, and clean check', async () => {
    const day1Late = new Date(2026, 10, 20, 23, 10, 0).getTime()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(day1Late)
    const dir = await makeTempDir('avenlo-sched-telemetry-fresh-')
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    ctx.llm.registerAdapter(['mock'], new DiaryJsonAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    await loop.create(SessionId('sched-fresh-root'), { provider: 'mock', model: 'mock' })

    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    cleanups.push(async () => { store.dispose() })
    await store.applyLife(
      { kind: 'settings', settings: { scheduleEnabled: false, dayplanEnabled: false, reviewEnabled: false, diaryEnabled: true, diaryHour: 23 } },
      { human: true },
      sig(),
    )

    const arbiter = new AttentionArbiter({
      now: () => Date.now(),
      isSilent: () => store.silent(),
      readProactivity: () => store.proactivity(),
    })
    cleanups.push(async () => { arbiter.dispose() })

    const lifetime = new AbortController()
    const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
    const scheduler = new CompanionLifeScheduler(ctx, store, bridge, lifetime.signal, undefined, { arbiter })
    cleanups.push(async () => {
      await scheduler.dispose()
      bridge.dispose()
    })

    // 1. Live guards (l0_focus / dnd / silent_mode / disabled) do not stick once cleared
    arbiter.updateFocusSignal({ desktopCategory: 'coding', continuousMinutes: 10, idleMs: 0 })
    await scheduler.runSilentBackgroundCheck(day1Late)
    expect(scheduler.status(day1Late).lastSkipReason).toBe('l0_focus')
    arbiter.updateFocusSignal({ desktopCategory: 'browser', continuousMinutes: 1, idleMs: 0 })
    expect(scheduler.status(day1Late).lastSkipReason).toBeNull()

    arbiter.updateFocusSignal({ desktopCategory: 'dnd', desktopPaused: true, pauseReason: 'dnd-fullscreen', continuousMinutes: 5 })
    await scheduler.runSilentBackgroundCheck(day1Late)
    expect(scheduler.status(day1Late).lastSkipReason).toBe('dnd')
    arbiter.updateFocusSignal({ desktopCategory: 'browser', desktopPaused: false, pauseReason: null, continuousMinutes: 1 })
    expect(scheduler.status(day1Late).lastSkipReason).toBeNull()

    await store.setSilent(true, sig())
    await scheduler.runSilentBackgroundCheck(day1Late)
    expect(scheduler.status(day1Late).lastSkipReason).toBe('silent_mode')
    await store.setSilent(false, sig())
    expect(scheduler.status(day1Late).lastSkipReason).toBeNull()

    await store.applyLife({ kind: 'settings', settings: { autoScheduleEnabled: false } }, { human: true }, sig())
    await scheduler.runSilentBackgroundCheck(day1Late)
    expect(scheduler.status(day1Late).lastSkipReason).toBe('disabled')
    await store.applyLife({ kind: 'settings', settings: { autoScheduleEnabled: true } }, { human: true }, sig())
    expect(scheduler.status(day1Late).lastSkipReason).toBeNull()

    // 2. budget_exhausted + lastError expires on Day 2 rollover and clears on sync()
    const genSpy = vi.spyOn(bridge, 'generateSilently')
    genSpy.mockRejectedValueOnce(new CompanionGenerationFailure('今日额度已满', 'DAILY_BUDGET_EXCEEDED'))
    await scheduler.runSilentBackgroundCheck(day1Late)
    expect(scheduler.status(day1Late)).toMatchObject({ lastSkipReason: 'budget_exhausted', lastError: '今日额度已满' })

    // Live guard override hides stale lastError while active, then restores same-day budget_exhausted on guard clear
    await store.setSilent(true, sig())
    expect(scheduler.status(day1Late)).toMatchObject({ lastSkipReason: 'silent_mode', lastError: null })
    await store.setSilent(false, sig())
    expect(scheduler.status(day1Late)).toMatchObject({ lastSkipReason: 'budget_exhausted', lastError: '今日额度已满' })

    // Midnight rollover immediately expires Day 1 budget_exhausted & lastError
    const day2Morning = new Date(2026, 10, 21, 9, 30, 0).getTime()
    nowSpy.mockReturnValue(day2Morning)
    expect(scheduler.status(day2Morning)).toMatchObject({ lastSkipReason: null, lastError: null })

    // Clean Day 2 check before diaryHour leaves skip/error clear
    await scheduler.runSilentBackgroundCheck(day2Morning)
    expect(scheduler.status(day2Morning)).toMatchObject({ lastRunAt: day2Morning, lastSkipReason: null, lastError: null })

    // Same-day sync() explicitly clears stale skip/error state
    nowSpy.mockReturnValue(day1Late)
    genSpy.mockRejectedValueOnce(new CompanionGenerationFailure('二次额度已满', 'DAILY_BUDGET_EXCEEDED'))
    await scheduler.runSilentBackgroundCheck(day1Late)
    expect(scheduler.status(day1Late).lastSkipReason).toBe('budget_exhausted')
    await scheduler.sync()
    expect(scheduler.status(day1Late)).toMatchObject({ lastSkipReason: null, lastError: null })
    genSpy.mockRestore()
  })

  it('R3 (P1 #3). preserves vibePreset & vibe_state when updatePersona/savePersona submits unchanged proactivity in full style', async () => {
    const home = await makeTempDir('avenlo-vibe-unchanged-')
    vi.stubEnv('DSH_HOME', home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')

    // 1. Store-level + SQLite persistence: full style save with unchanged proactivity keeps vibePreset & posture
    const store1 = await CompanionStore.open(dbPath)
    await store1.setVibePreset('quiet-companion', sig())
    const sid = SessionId('vibe-unchanged-root')
    await store1.attachSession(sid)
    const beforeStyle = store1.persona().style
    await store1.updatePersona({ style: { ...beforeStyle, cute: 2, custom: '更偏口语一点' } }, sig())
    expect(store1.currentVibePreset()).toBe('quiet-companion')
    expect(store1.proactivity()).toBe(25)
    expect(store1.postureFor(sid)?.label).toBe('轻声陪学')
    store1.dispose()

    const store2 = await CompanionStore.open(dbPath)
    expect(store2.currentVibePreset()).toBe('quiet-companion')
    expect(store2.proactivity()).toBe(25)
    store2.dispose()

    // 2. Runtime Remote savePersona: unchanged proactivity emits ONLY ['persona'] (no 'vibe') and preserves preset
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)
    const owner = asPrincipal(ctx, { kind: 'owner' })
    const events: string[] = []
    ctx.on('avenlo/companion-updated', (detail) => { events.push(detail.kind) })

    await owner.setVibePreset('quiet-companion', sig())
    events.length = 0

    const current = owner.persona(sig())
    await owner.savePersona(
      { style: { ...current.style, cute: current.style.cute === 2 ? 0 : 2 } },
      { name: current.name, description: current.description, style: current.style },
      sig(),
    )
    expect(events).toEqual(['persona'])
    expect((await owner.getLifeHeroSnapshot(undefined, sig())).vibePreset).toBe('quiet-companion')
    expect(ctx.avenloCompanion.proactivity()).toBe(25)

    // Changing proactivity via savePersona clears preset and emits ['persona', 'vibe']
    events.length = 0
    const nextCurrent = owner.persona(sig())
    await owner.savePersona(
      { style: { ...nextCurrent.style, proactivity: 72 } },
      { name: nextCurrent.name, description: nextCurrent.description, style: nextCurrent.style },
      sig(),
    )
    expect(events).toEqual(['persona', 'vibe'])
    expect((await owner.getLifeHeroSnapshot(undefined, sig())).vibePreset).toBe('normal-buddy')
    expect(ctx.avenloCompanion.proactivity()).toBe(72)
  })

  it('R4 (P1 #4). prunes invalidatedEvidenceIds from evidenceMemoryIds on confirm so startup reconciliation never re-flags', async () => {
    const dir = await makeTempDir('avenlo-growth-confirm-prune-')
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const store = await CompanionStore.open(dbPath)
    cleanups.push(async () => { store.dispose() })

    const partial = await store.addGrowth({
      text: '偏好先梳理不变量再动代码',
      source: 'test-seed',
      layer: 'trait',
      stream: 'subjective_insight',
      evidenceMemoryIds: ['mem-dead', 'mem-live'],
    })
    const single = await store.addGrowth({
      text: '深夜倾向使用简短回复',
      source: 'test-seed',
      layer: 'evidence',
      stream: 'subjective_insight',
      evidenceMemoryIds: ['mem-dead'],
    })

    const forgot = await store.reconcileMemoryChange({ kind: 'forget', affectedIds: ['mem-dead'] })
    expect(forgot.flaggedIds).toContain(partial.id)
    expect(forgot.demotedIds).toContain(single.id)

    await store.resolveGrowthReview(partial.id, 'confirm', sig())
    await store.resolveGrowthReview(single.id, 'confirm', sig())

    const afterPartial = store.persona().growth.find(g => g.id === partial.id)
    const afterSingle = store.persona().growth.find(g => g.id === single.id)
    expect(afterPartial?.evidenceStatus).toBe('grounded')
    expect(afterPartial?.invalidatedEvidenceIds).toBeUndefined()
    expect(afterPartial?.evidenceMemoryIds).toEqual(['mem-live'])
    expect(afterSingle?.evidenceStatus).toBe('grounded')
    expect(afterSingle?.invalidatedEvidenceIds).toBeUndefined()
    expect(afterSingle?.evidenceMemoryIds).toBeUndefined()

    // Simulate restart startup sweep against remaining live memories: neither node is re-flagged or re-demoted
    const reopened = await CompanionStore.open(dbPath)
    cleanups.push(async () => { reopened.dispose() })
    const sweepCtx = new Context()
    cleanups.push(() => sweepCtx.fiber.dispose())
    Reflect.apply(sweepCtx.reflect.provide.bind(sweepCtx.reflect), undefined, ['avenloMemoryContext', {
      hasLiveMemory: (id: string) => id === 'mem-live',
    }])
    const onChanged = vi.fn()
    await reconcileStartupMemoryEvidence({
      ctx: sweepCtx,
      store: reopened,
      signal: sig(),
      onChanged,
    })
    expect(onChanged).not.toHaveBeenCalled()
    expect(reopened.persona().growth.find(g => g.id === partial.id)?.evidenceStatus).toBe('grounded')
    expect(reopened.persona().growth.find(g => g.id === single.id)?.evidenceStatus).toBe('grounded')
  })

  it('R5. exposes AttentionArbiter.hasRemoteDeliveryChannel() tracking proactive remote channel registration', () => {
    const arbiter = new AttentionArbiter({
      now: () => 100_000,
      isSilent: () => false,
      readProactivity: () => 50,
    })
    cleanups.push(async () => { arbiter.dispose() })

    expect(arbiter.hasRemoteDeliveryChannel()).toBe(false)

    const offQq = arbiter.registerProactiveDeliveryChannel({
      id: 'qq-owner-dm',
      routeAndDeliver: async input => ({
        delivered: true,
        surface: 'qq_owner_dm',
        eventKey: input.eventKey,
        reason: 'delivered',
      }),
    })
    expect(arbiter.hasRemoteDeliveryChannel()).toBe(true)

    const offBackup = arbiter.registerProactiveDeliveryChannel({
      id: 'backup-channel',
      routeAndDeliver: async input => ({
        delivered: true,
        surface: 'qq_owner_dm',
        eventKey: input.eventKey,
        reason: 'delivered',
      }),
    })
    expect(arbiter.hasRemoteDeliveryChannel()).toBe(true)

    offQq()
    expect(arbiter.hasRemoteDeliveryChannel()).toBe(true)
    offQq() // idempotent
    expect(arbiter.hasRemoteDeliveryChannel()).toBe(true)

    offBackup()
    expect(arbiter.hasRemoteDeliveryChannel()).toBe(false)
  })
})
