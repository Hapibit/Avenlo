import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import { AttentionGate } from '../../companion/src/attention-arbiter.ts'
import * as petPlugin from '../src/index.ts'
import {
  buildUnifiedProspectiveIntents,
  formatProspectiveIntentNote,
} from '../src/prospective-intents.ts'
import { ProactiveEngine, type ProactivePulseView } from '../src/proactive-engine.ts'
import type { PetProfile } from '../src/types.ts'
import { createMockPetAgent } from './test-llm-mock.ts'

const proMemoryCleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of proMemoryCleanups.splice(0).reverse()) await cleanup()
  vi.unstubAllEnvs()
})

class NoopAdapter extends LlmAdapter {
  override async * stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function makeProfile(overrides: Partial<PetProfile> = {}): PetProfile {
  return {
    name: '大肥鱼',
    sizePx: 200,
    sizePercent: 18,
    anchor: 'bottom-right',
    offsetX: 24,
    offsetY: 24,
    fixed: false,
    workEnabled: true,
    clickSound: true,
    notifications: true,
    lockScreen: false,
    tray: true,
    frequency: { idle: 30, turn: 10, move: 14, action: 46 },
    physics: {
      gravity: 1400,
      elasticity: 0.78,
      friction: 2.5,
      force: 1,
      topBounce: true,
      petCollision: true,
      collisionShake: true,
      tiltGravity: true,
      shakeThrow: true,
    },
    proactiveChat: {
      enabled: true,
      vibePreset: 'chatty-clingy',
      dailyMaxTurns: 10,
      dailyMaxTokens: 10_000,
    },
    ...overrides,
  }
}

describe('Pro-Memory unified prospective intents & proactive feedback self-calibration', () => {
  it('unifies companion promises, pet todos, and memory promises with cross-island deduplication, cue ordering, and one-shot retirement', () => {
    const now = new Date('2026-11-06T14:00:00+08:00').getTime()
    const unified = buildUnifiedProspectiveIntents({
      nowMs: now,
      petTodos: [
        { id: 'todo-1', text: '下午三点评审架构方案', dueAt: now + 60 * 60_000 }, // due-soon
        { id: 'todo-2', text: '提交本周工作周报', dueAt: now - 30 * 60_000 }, // overdue
      ],
      companionPromises: [
        '提交本周工作周报（约定日期：2026-11-06）', // near-duplicate of todo-2 -> deduped!
        { id: 'prom-2', text: '晚上一起复习线性代数特征值', targetDate: '2026-11-06' }, // time-window
      ],
      memoryPromises: [
        { id: 'mem-1', text: '提交本周工作周报' }, // duplicate of todo-2 -> deduped!
        { id: 'mem-2', text: '周末去公园散步拍照' }, // return-greeting
      ],
      maxItems: 5,
    })

    expect(unified).toHaveLength(4)
    expect(unified[0]?.triggerCue).toBe('overdue')
    expect(unified[0]?.text).toBe('提交本周工作周报')
    expect(unified[1]?.triggerCue).toBe('due-soon')
    expect(unified[1]?.text).toBe('下午三点评审架构方案')
    expect(unified[2]?.triggerCue).toBe('time-window')
    expect(unified[3]?.triggerCue).toBe('return-greeting')

    const note = formatProspectiveIntentNote(unified, 2)
    expect(note).toContain('统一前瞻约定/待办（已跨源去重）')
    expect(note).toContain('提交本周工作周报（已临近/到期')
    expect(note).toContain('下午三点评审架构方案（2小时内到期')

    // One-shot retirement excludes the retired intent ID cleanly
    const retired = new Set([unified[0]!.id])
    const afterRetire = buildUnifiedProspectiveIntents({
      nowMs: now,
      petTodos: [
        { id: 'todo-1', text: '下午三点评审架构方案', dueAt: now + 60 * 60_000 },
        { id: 'todo-2', text: '提交本周工作周报', dueAt: now - 30 * 60_000 },
      ],
      retiredIntentIds: retired,
    })
    expect(afterRetire.map(i => i.text)).toEqual(['下午三点评审架构方案'])
  })

  it('classifies next-calendar-day todos within 24h as tomorrow instead of today', () => {
    const now = new Date('2026-11-06T21:00:00+08:00').getTime()
    const unified = buildUnifiedProspectiveIntents({
      nowMs: now,
      petTodos: [
        { id: 'todo-today', text: '今晚完成接口文档收尾', dueAt: new Date('2026-11-06T23:30:00+08:00').getTime() },
        { id: 'todo-tomorrow', text: '明天下午验收灰度发布', dueAt: new Date('2026-11-07T15:00:00+08:00').getTime() },
      ],
      maxItems: 5,
    })

    expect(unified.find(i => i.text === '今晚完成接口文档收尾')?.triggerCue).toBe('time-window')
    expect(unified.find(i => i.text === '明天下午验收灰度发布')?.triggerCue).toBe('tomorrow')
    expect(formatProspectiveIntentNote(unified, 2)).toContain('明天下午验收灰度发布（明日待办/约定')
  })

  it('auto-calibrates ProactiveEngine & AttentionGate from replied / dismissed / ignored / silenced_after outcomes and retires replied intents', async () => {
    let now = new Date('2026-11-06T10:00:00+08:00').getTime()
    let profile = makeProfile()
    const gate = new AttentionGate({
      now: () => now,
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 80,
    })
    const emittedNoticeIds: string[] = []
    const pushNotice = vi.fn((_sid: SessionId | null, _text: string, _ttl: number, opts?: { noticeId?: string }) => {
      if (opts?.noticeId !== undefined) emittedNoticeIds.push(opts.noticeId)
      return true
    })
    const clearNotices = vi.fn()
    const prompts: string[] = []
    const rootAgent = createMockPetAgent({
      sessionId: SessionId('pro-mem-root'),
      handler: async ({ prompt }) => {
        prompts.push(prompt)
        return { kind: 'text' as const, text: '下午三点快到评审啦，记得留五分钟喝口水。' }
      },
    })

    const pulse: ProactivePulseView = {
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 1_000,
      continuousCategoryMs: 10 * 60_000,
      switchCount5m: 1,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    }

    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      noticeTtlMs: 14_000,
      attentionGate: gate,
      readProfile: () => profile,
      allRootsIdle: () => true,
      resolveRootAgent: () => rootAgent,
      isSilent: () => false,
      readDesktopPulse: () => pulse,
      readUpcomingTodos: () => [{ text: '下午三点评审架构方案', dueAt: now + 45 * 60_000 }],
      readAmbientNow: () => ({ duePromises: ['晚上一起看线性代数笔记'] }),
      readMemoryDigest: () => ({
        items: [{ id: 'mem-prom-1', kind: 'promise', text: '周末一起去公园' }],
      }),
      pushNotice,
      clearNotices,
    })

    // 1. Trigger a Tier B opener -> injects unified prospective intents
    now += 40 * 60_000
    expect(await engine.evaluateTick()).toBe(true)
    expect(prompts[0]).toContain('统一前瞻约定/待办（已跨源去重）')
    expect(prompts[0]).toContain('下午三点评审架构方案')

    const firstKind = emittedNoticeIds[0]?.startsWith('proactive-tierb-daily-first-open-')
      ? 'daily-first-open'
      : emittedNoticeIds[0]?.startsWith('proactive-tierb-next-day-continuation-')
        ? 'next-day-continuation'
        : 'ambient-checkin'

    // User replies within 5 minutes -> auto records 'replied', lowers cooldown multiplier, and retires primary intent!
    const beforeRetireCount = engine.getUnifiedProspectiveIntents('pro-mem-root', now).length
    now += 30_000
    engine.recordUserActivity()
    const afterReply = engine.getCalibrationSnapshot(firstKind)
    expect(afterReply.replied).toBe(1)
    expect(afterReply.cooldownMultiplier).toBeLessThan(1)
    expect(gate.getAmbientCalibration(firstKind).replied).toBe(1)
    expect(engine.getUnifiedProspectiveIntents('pro-mem-root', now).length).toBe(beforeRetireCount - 1)

    // 2. Explicit 'dismissed' raises cooldown multiplier on both engine and AttentionGate
    const dismissSnap = engine.recordNoticeFeedback('dismissed', { kind: 'ambient-checkin', nowMs: now })
    expect(dismissSnap.dismissed).toBe(1)
    expect(dismissSnap.cooldownMultiplier).toBeCloseTo(1.5, 3)
    expect(gate.getAmbientCalibration('ambient-checkin').dismissed).toBe(1)

    // 3. Calibrated cooldown (1.5x after 'dismissed') blocks premature emission at 2.5h,
    //    then once past 3.1h a notice fires; letting TTL + 30s grace expire records auto 'ignored'.
    now += 2.5 * 60 * 60_000
    expect(await engine.evaluateTick()).toBe(false)
    now += 40 * 60_000 // total 3h10m -> past calibrated cooldown
    expect(await engine.evaluateTick()).toBe(true)
    const secondNoticeId = emittedNoticeIds.at(-1) ?? ''
    const secondKind = secondNoticeId.startsWith('proactive-tierb-ambient-checkin-')
      ? 'ambient-checkin'
      : secondNoticeId.startsWith('proactive-neglected-3h-')
        ? 'neglected-3h'
        : 'ambient-checkin'
    now += 60_000 // > 14s TTL + 30s grace
    await engine.evaluateTick()
    expect(engine.getCalibrationSnapshot(secondKind).ignored).toBe(1)
    expect(gate.getAmbientCalibration(secondKind).ignored).toBe(1)

    // 4. Emit another notice, then switch to focus-silent via syncSettings() within 10m -> auto 'silenced_after'
    now += 4 * 60 * 60_000
    expect(await engine.evaluateTick()).toBe(true)
    const thirdNoticeId = emittedNoticeIds.at(-1) ?? ''
    const thirdKind = thirdNoticeId.startsWith('proactive-tierb-ambient-checkin-')
      ? 'ambient-checkin'
      : thirdNoticeId.startsWith('proactive-neglected-3h-')
        ? 'neglected-3h'
        : 'ambient-checkin'
    now += 5_000
    profile = makeProfile({
      proactiveChat: { enabled: true, vibePreset: 'focus-silent', dailyMaxTurns: 10, dailyMaxTokens: 10_000 },
    })
    engine.syncSettings()
    const afterSilence = engine.getCalibrationSnapshot(thirdKind)
    expect(afterSilence.silencedAfter).toBe(1)
    expect(afterSilence.cooldownMultiplier).toBeGreaterThanOrEqual(2.0)
    expect(gate.getAmbientCalibration(thirdKind).silencedAfter).toBe(1)
    engine.dispose()
  })

  it('deduplicates long memory promises across digestHook & prospectiveIntentNote, prevents retired intents from leaking, supersedes tentative ignored within reply/silence windows, and persists feedback state', async () => {
    let now = new Date('2026-11-07T10:00:00+08:00').getTime()
    let profile = makeProfile()
    const gate = new AttentionGate({
      now: () => now,
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 85,
    })
    const prompts: string[] = []
    const rootAgent = createMockPetAgent({
      sessionId: SessionId('pro-mem-regress'),
      handler: async ({ prompt }) => {
        prompts.push(prompt)
        return { kind: 'text' as const, text: '嗨，记得下午三点的方案评审哦。' }
      },
    })
    const pulse: ProactivePulseView = {
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 5_000,
      continuousCategoryMs: 10 * 60_000,
      switchCount5m: 1,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    }
    const longPromiseText = '这周日晚上八点一起线上复盘本季度前后端架构重构进展以及待办任务清单总结'
    let persistedState: ReturnType<ProactiveEngine['exportFeedbackState']> | undefined

    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      noticeTtlMs: 14_000,
      attentionGate: gate,
      readProfile: () => profile,
      allRootsIdle: () => true,
      resolveRootAgent: () => rootAgent,
      isSilent: () => false,
      readDesktopPulse: () => pulse,
      readUpcomingTodos: () => [{ id: 'td-1', text: '下午三点评审架构方案', dueAt: now + 45 * 60_000 }],
      readMemoryDigest: () => ({
        items: [{ id: 'long-prom-1', kind: 'promise', text: longPromiseText }],
      }),
      pushNotice: vi.fn(() => true),
      clearNotices: vi.fn(),
      onFeedbackStateChanged: (next) => { persistedState = next },
    })

    // 1. Long memory promise (>36 chars) appears in digestHook, NOT duplicated into prospectiveIntentNote;
    //    and pet todo appears once via unified prospectiveIntentNote (not repeated as raw 用户待办提醒)
    now += 40 * 60_000
    expect(await engine.evaluateTick()).toBe(true)
    const firstPrompt = prompts[0] ?? ''
    expect(firstPrompt).toContain(longPromiseText.slice(0, 36))
    // Appears once in contextNotes digestHook and once in next-day-continuation body (not duplicated in prospectiveIntentNote).
    expect(firstPrompt.split(longPromiseText.slice(0, 20)).length - 1).toBe(2)
    expect(firstPrompt).toContain('统一前瞻约定/待办（已跨源去重）:下午三点评审架构方案')
    expect(firstPrompt).not.toContain('用户待办提醒:下午三点评审架构方案')

    // 2. Simulate 60s poll ticking AFTER TTL+30s -> marks tentative 'ignored',
    //    then user replies at t=90s (inside 5m reply window) -> supersedes tentative 'ignored' cleanly!
    now += 60_000
    await engine.evaluateTick()
    expect(engine.getCalibrationSnapshot('next-day-continuation').ignored).toBe(1)
    expect(gate.getAmbientCalibration('next-day-continuation').ignored).toBe(1)

    now += 30_000 // total 90s <= 5m reply window
    engine.recordUserActivity()
    const afterLateReply = engine.getCalibrationSnapshot('next-day-continuation')
    expect(afterLateReply.ignored).toBe(0)
    expect(afterLateReply.replied).toBe(1)
    expect(afterLateReply.cooldownMultiplier).toBeCloseTo(0.85, 3)
    expect(gate.getAmbientCalibration('next-day-continuation').ignored).toBe(0)
    expect(gate.getAmbientCalibration('next-day-continuation').replied).toBe(1)
    // Primary intent td-1 was retired on reply -> MUST NOT leak into next Tier-B prompt!
    expect(engine.getUnifiedProspectiveIntents('pro-mem-regress', now).some(i => i.id === 'todo:td-1')).toBe(false)

    // 3. Emit next notice -> tick 60s (tentative ignored) -> switch to focus-silent at 120s (<= 10m window)
    //    -> cleanly supersedes tentative ignored into silenced_after without double-penalizing!
    now += 40 * 60_000
    expect(await engine.evaluateTick()).toBe(true)
    const secondPrompt = prompts[1] ?? ''
    expect(secondPrompt).not.toContain('下午三点评审架构方案') // retired todo NEVER leaks!

    now += 60_000
    await engine.evaluateTick()
    expect(engine.getCalibrationSnapshot('ambient-checkin').ignored).toBe(1)

    now += 60_000 // total 2m <= 10m silence window
    profile = makeProfile({
      proactiveChat: { enabled: true, vibePreset: 'focus-silent', dailyMaxTurns: 10, dailyMaxTokens: 10_000 },
    })
    engine.syncSettings()
    const afterLateSilence = engine.getCalibrationSnapshot('ambient-checkin')
    expect(afterLateSilence.ignored).toBe(0)
    expect(afterLateSilence.silencedAfter).toBe(1)
    expect(afterLateSilence.cooldownMultiplier).toBeCloseTo(2.0, 3)
    expect(gate.getAmbientCalibration('ambient-checkin').ignored).toBe(0)
    expect(gate.getAmbientCalibration('ambient-checkin').silencedAfter).toBe(1)
    expect(persistedState).toBeDefined()

    // 4. Restart hydration: new engine + new AttentionGate restore persisted calibration & retired intents!
    const gate2 = new AttentionGate({ now: () => now, isSilent: () => false, hasActiveCall: () => false, readProactivity: () => 85 })
    const engine2 = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      attentionGate: gate2,
      readProfile: () => makeProfile(),
      allRootsIdle: () => true,
      resolveRootAgent: () => undefined,
      isSilent: () => false,
      readUpcomingTodos: () => [{ id: 'td-1', text: '下午三点评审架构方案', dueAt: now + 45 * 60_000 }],
      pushNotice: vi.fn(() => true),
      clearNotices: vi.fn(),
      initialFeedbackState: persistedState!,
    })
    expect(engine2.getCalibrationSnapshot('ambient-checkin').cooldownMultiplier).toBeCloseTo(2.0, 3)
    expect(gate2.getAmbientCalibration('ambient-checkin').cooldownMultiplier).toBeCloseTo(2.0, 3)
    expect(engine2.getUnifiedProspectiveIntents('pro-mem-regress', now).some(i => i.id === 'todo:td-1')).toBe(false)
    engine.dispose()
    engine2.dispose()
  })

  it('keeps recordNoticeFeedback idempotent per resolved noticeId, preserves Day-2 Tier-B ledger across midnight rollover, and bridges hydrateAmbientCalibration/supersedeAmbientIgnored via avenlo-pet host plugin', async () => {
    let now = new Date('2026-12-04T23:59:58+08:00').getTime()
    const gate = new AttentionGate({
      now: () => now,
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 85,
    })
    const emittedNoticeIds: string[] = []
    let resolveTierB: ((value: { kind: 'text'; text: string }) => void) | undefined
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      noticeTtlMs: 14_000,
      attentionGate: gate,
      readProfile: () => makeProfile(),
      allRootsIdle: () => true,
      resolveRootAgent: () => createMockPetAgent({
        sessionId: SessionId('pro-mem-idemp'),
        handler: () => new Promise<{ kind: 'text'; text: string }>((resolve) => {
          resolveTierB = resolve
        }),
      }),
      isSilent: () => false,
      pushNotice: (_sid, _text, _ttl, opts) => {
        if (opts?.noticeId !== undefined) emittedNoticeIds.push(opts.noticeId)
        return true
      },
      clearNotices: vi.fn(),
    })

    // 1. Midnight rollover during in-flight Tier B LLM generation preserves Day-2 usage counters
    const pendingTick = engine.evaluateTick()
    await vi.waitFor(() => {
      expect(resolveTierB).toBeDefined()
    })
    now = new Date('2026-12-05T00:00:02+08:00').getTime()
    resolveTierB?.({ kind: 'text', text: '跨午夜啦，早点休息呀～' })
    expect(await pendingTick).toBe(true)
    const usageAfterMidnight = engine.getDailyUsage()
    expect(usageAfterMidnight.dailyTurnsUsed).toBe(1)
    expect(usageAfterMidnight.dailyTokensUsed).toBeGreaterThan(0)

    const firstNoticeId = emittedNoticeIds[0]!
    const firstKind = firstNoticeId.startsWith('proactive-tierb-daily-first-open-')
      ? 'daily-first-open'
      : 'ambient-checkin'

    // 2. Reply resolves firstNoticeId -> a subsequent dismiss for the SAME noticeId MUST be an idempotent no-op
    now += 15_000
    engine.recordUserActivity()
    const afterReply = engine.getCalibrationSnapshot(firstKind)
    expect(afterReply.replied).toBe(1)
    expect(afterReply.dismissed).toBe(0)
    const afterPostReplyDismiss = engine.recordNoticeFeedback('dismissed', { noticeId: firstNoticeId, nowMs: now + 1_000 })
    expect(afterPostReplyDismiss.replied).toBe(1)
    expect(afterPostReplyDismiss.dismissed).toBe(0)
    expect(afterPostReplyDismiss.cooldownMultiplier).toBe(afterReply.cooldownMultiplier)
    expect(gate.getAmbientCalibration(firstKind).dismissed).toBe(0)

    // 3. Duplicate dismiss for the SAME noticeId (e.g., two windows or retry) only penalizes ONCE
    const dupId = 'proactive-tierb-ambient-checkin-550e8400-e29b-41d4-a716-446655440099'
    const firstDismiss = engine.recordNoticeFeedback('dismissed', { noticeId: dupId, nowMs: now + 2_000 })
    expect(firstDismiss.dismissed).toBe(1)
    expect(firstDismiss.cooldownMultiplier).toBeCloseTo(1.5, 3)
    const secondDismiss = engine.recordNoticeFeedback('dismissed', { noticeId: dupId, nowMs: now + 3_000 })
    expect(secondDismiss.dismissed).toBe(1)
    expect(secondDismiss.cooldownMultiplier).toBeCloseTo(1.5, 3)
    expect(gate.getAmbientCalibration('ambient-checkin').dismissed).toBe(1)
    engine.dispose()

    // 4. Host avenlo-pet plugin forwards hydrateAmbientCalibration on startup from avenlo-core.sqlite
    const { closeAllPetCoreDbs, openPetCoreDb } = await import('../src/core-db-client.ts')
    const home = await mkdtemp(join(tmpdir(), 'avenlo-pet-gate-bridge-'))
    proMemoryCleanups.push(async () => {
      closeAllPetCoreDbs()
      if (!resolve(home).startsWith(resolve(tmpdir()) + sep + 'avenlo-pet-gate-bridge-')) {
        throw new Error('unexpected cleanup path')
      }
      await rm(home, { recursive: true, force: true })
    })
    vi.stubEnv('DSH_HOME', home)
    const coreDbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const seededDb = openPetCoreDb(coreDbPath)
    seededDb.withImmediateTx((tx) => {
      tx.prepare(
        `INSERT INTO pet_proactive_feedback (singleton, payload_json, updated_at)
         VALUES (1, ?, ?)
         ON CONFLICT(singleton) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at`,
      ).run(JSON.stringify({
        version: 1,
        calibration: [{
          kind: 'ambient-checkin',
          cooldownMultiplier: 2.25,
          consecutiveNegative: 2,
          positiveStreak: 0,
          replied: 0,
          dismissed: 2,
          ignored: 0,
          silencedAfter: 0,
        }],
        retiredIntentIds: [],
      }), Date.now())
    })
    seededDb.close()

    const ctx = new Context()
    proMemoryCleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    ctx.llm.registerAdapter(['mock'], new NoopAdapter())
    await mountAgentLoopTestHarness(ctx)
    const hostGate = new AttentionGate({
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 80,
    })
    const hydrateSpy = vi.spyOn(hostGate, 'hydrateAmbientCalibration')
    const attentionGateKey: string = 'avenloAttentionGate'
    ctx.provide(attentionGateKey, hostGate)
    await ctx.plugin(petPlugin)
    expect(hydrateSpy).toHaveBeenCalledTimes(1)
    expect(hostGate.getAmbientCalibration('ambient-checkin').cooldownMultiplier).toBeCloseTo(2.25, 3)

    // PetUiRemote.recordNoticeFeedback MUST enforce owner principal and AbortSignal checks
    const sig = new AbortController().signal
    expect(() => ctx.avenloPetUi.recordNoticeFeedback({ outcome: 'dismissed', noticeId: 'proactive-test-1' }, sig))
      .toThrow(/仅拥有者owner界面可操作桌宠/u)
    const aborted = new AbortController()
    aborted.abort(new Error('caller cancelled'))
    const ownerPet = ctx.extend({
      invocation: {
        request: { namespace: 'avenloPet', method: 'recordNoticeFeedback', args: {} },
        service: 'avenloPetUi',
        peer: {
          id: 'owner-peer' as never,
          ctx,
          principal: { kind: 'owner' },
          interactions: 'none',
          signal: sig,
          dispose: async () => {},
        },
        signal: sig,
        uplink: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true as const, value: undefined }) }) }),
      },
    }).avenloPetUi
    expect(() => ownerPet.recordNoticeFeedback({ outcome: 'dismissed', noticeId: 'proactive-test-1' }, aborted.signal))
      .toThrow(/caller cancelled/u)
    const okFeedback = ownerPet.recordNoticeFeedback({ outcome: 'dismissed', noticeId: 'proactive-test-2' }, sig)
    expect(okFeedback.ok).toBe(true)

    // Real cross-service toggle: setProactiveSettings({ ambientSightEnabled: true }) invokes avenloDesktopPulse.setEnabled,
    // and getProactiveSettings reflects authoritative pulse.isEnabled() when pet.json diverges.
    let pulseEnabled = false
    const pulseSetEnabled = vi.fn((next: boolean) => { pulseEnabled = next })
    const pulseKey: string = 'avenloDesktopPulse'
    ctx.provide(pulseKey, {
      setEnabled: pulseSetEnabled,
      isEnabled: () => pulseEnabled,
      current: () => ({ enabled: pulseEnabled, paused: !pulseEnabled, category: 'blind', sampledAt: Date.now() }),
    })
    const updatedProactive = await ownerPet.setProactiveSettings({ ambientSightEnabled: true }, sig)
    expect(updatedProactive.ambientSightEnabled).toBe(true)
    expect(pulseSetEnabled).toHaveBeenCalledWith(true)
    pulseEnabled = false
    expect(ownerPet.getProactiveSettings({}, sig).ambientSightEnabled).toBe(false)
    pulseEnabled = true
    expect(ownerPet.getProactiveSettings({}, sig).ambientSightEnabled).toBe(true)
  })
})
