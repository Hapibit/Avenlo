import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { closeAllPetCoreDbs, openPetCoreDb } from '../src/core-db-client.ts'
import { ProactiveEngine } from '../src/proactive-engine.ts'
import {
  buildRelationshipCadenceSignal,
  computeRelationshipTimingFactor,
  MINUTE_MS,
  scaleVibePolicyByRelationship,
  VIBE_POLICIES,
} from '../src/proactive-timing.ts'
import {
  COMPANION_REL_STAGE_EVENT_PREFIX,
  COMPANION_RELATIONSHIP_CHANGED_EVENT,
  createRelationshipGrowthBridge,
  parseRelationshipSnapshot,
  resolveTargetPetGrowthStage,
} from '../src/relationship-growth-bridge.ts'
import { PetStore } from '../src/store.ts'
import { readPetStatePayload } from '../src/store-runtime-views.ts'
import type { PetGrowthStage, PetProfile, PetView } from '../src/types.ts'
import { createMockPetAgent } from './test-llm-mock.ts'

const tempRoots: string[] = []
const openedStores: PetStore[] = []
const activeContexts: Context[] = []

function manifestJson(id: string): string {
  return JSON.stringify({
    id,
    version: '1',
    actions: [
      { name: 'idle', file: 'idle.webm', role: 'idle' },
      { name: 'wave', file: 'wave.webm', role: 'action' },
    ],
  })
}

function syntheticFiles(): { path: string; dataBase64: string }[] {
  return ['idle.webm', 'wave.webm'].map(path => ({
    path,
    dataBase64: Buffer.from(`synthetic-${path}`).toString('base64'),
  }))
}

function buddyProfile(vibePreset: NonNullable<PetProfile['proactiveChat']>['vibePreset'] = 'chatty-clingy'): PetProfile {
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
      enabled: vibePreset !== 'focus-silent',
      vibePreset,
    },
  }
}

function emitRelationshipChanged(ctx: Context, payload: Record<string, unknown>): void {
  const emitFn: unknown = Reflect.get(ctx, 'emit')
  if (typeof emitFn !== 'function') throw new Error('ctx.emit unavailable')
  Reflect.apply(emitFn, ctx, [COMPANION_RELATIONSHIP_CHANGED_EVENT, payload])
}

function provideOptionalService(ctx: Context, name: string, service: unknown): void {
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, [name, service])
}

async function createGrowthStoreFixture(): Promise<{
  readonly path: string
  readonly store: PetStore
  readonly signal: AbortSignal
  readonly stages: readonly PetGrowthStage[]
}> {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-rel-growth-'))
  tempRoots.push(root)
  const path = join(root, 'avenlo-core.sqlite')
  const store = await PetStore.open(path)
  openedStores.push(store)
  const signal = new AbortController().signal

  const basePending = await store.importAppearance(manifestJson('fish-base'), syntheticFiles(), store.view().revision, signal)
  await store.confirmAppearance(basePending.pendingAppearance!.requestId, true, '', signal)

  const form2Pending = await store.importAppearance(manifestJson('fish-gold'), syntheticFiles(), store.view().revision, signal)
  await store.confirmAppearance(form2Pending.pendingAppearance!.requestId, true, '', signal)

  const restoreBase = await store.configure({ appearance: { id: 'fish-base', version: '1' }, enabled: true }, store.view().revision, signal)
  await store.confirmAppearance(restoreBase.pendingAppearance!.requestId, true, '', signal)

  const stages: PetGrowthStage[] = [
    { id: 'stage-0', label: '初识形态', appearanceId: 'fish-base', appearanceVersion: '1' },
    { id: 'stage-1', label: '默契形态', appearanceId: 'fish-base', appearanceVersion: '1' },
    { id: 'stage-2', label: '搭子形态', appearanceId: 'fish-base', appearanceVersion: '1' },
    { id: 'stage-3', label: '灵魂金鱼', appearanceId: 'fish-gold', appearanceVersion: '1' },
  ]
  return { path, store, signal, stages }
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const ctx of activeContexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const store of openedStores.splice(0)) await store.close()
  closeAllPetCoreDbs()
  for (const root of tempRoots.splice(0)) {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-rel-growth-')) {
      throw new Error('cleanup outside fixture')
    }
    await rm(root, { recursive: true, force: true })
  }
})

describe('relationship-driven automatic pet stage evolution', () => {
  it('resolves monotonic forward growth targets and skips disabled, empty, pending, or regressive states', () => {
    const stages: PetGrowthStage[] = [
      { id: 's0', label: '初遇', appearanceId: 'fish', appearanceVersion: '1' },
      { id: 's1', label: '渐熟', appearanceId: 'fish', appearanceVersion: '1' },
      { id: 's2', label: '搭子', appearanceId: 'fish', appearanceVersion: '1' },
      { id: 's3', label: '老友', appearanceId: 'fish-pro', appearanceVersion: '1' },
    ]
    const makeView = (overrides: Partial<Pick<PetView, 'growth' | 'pendingAppearance'>> = {}): Pick<PetView, 'growth' | 'pendingAppearance'> => ({
      growth: { enabled: true, currentStageId: null, stages },
      pendingAppearance: null,
      ...overrides,
    })

    // Guard rails: disabled, empty stages, pending appearance, empty snapshot
    expect(
      resolveTargetPetGrowthStage(makeView({ growth: { enabled: false, currentStageId: null, stages } }), { stageIndex: 2 }),
    ).toBeUndefined()
    expect(
      resolveTargetPetGrowthStage(makeView({ growth: { enabled: true, currentStageId: null, stages: [] } }), { stageIndex: 2 }),
    ).toBeUndefined()
    expect(resolveTargetPetGrowthStage(makeView({
      pendingAppearance: { requestId: 'req-1', id: 'fish-pro', version: '1', revision: 2, actions: [] },
    }), { stageIndex: 2 })).toBeUndefined()
    expect(resolveTargetPetGrowthStage(makeView(), undefined)).toBeUndefined()
    expect(parseRelationshipSnapshot({})).toBeUndefined()

    // Score band mapping: 0..14 -> 0, 15..44 -> 1, 45..89 -> 2, 90+ -> 3
    expect(resolveTargetPetGrowthStage(makeView(), { score: 10 })).toEqual({
      targetStage: stages[0],
      targetIndex: 0,
      eventId: `${COMPANION_REL_STAGE_EVENT_PREFIX}s0`,
    })
    expect(resolveTargetPetGrowthStage(makeView(), { score: 25 })?.targetStage.id).toBe('s1')
    expect(resolveTargetPetGrowthStage(makeView(), { score: 65 })?.targetStage.id).toBe('s2')
    expect(resolveTargetPetGrowthStage(makeView(), { score: 92 })?.targetStage.id).toBe('s3')

    // Explicit stageIndex clamps safely to stages.length - 1
    expect(resolveTargetPetGrowthStage(makeView(), { stageIndex: 9 })?.targetStage.id).toBe('s3')

    // Strictly monotone forward: already at or beyond target never regresses
    expect(resolveTargetPetGrowthStage(makeView({ growth: { enabled: true, currentStageId: 's2', stages } }), { stageIndex: 2 })).toBeUndefined()
    expect(resolveTargetPetGrowthStage(makeView({ growth: { enabled: true, currentStageId: 's2', stages } }), { stageIndex: 1 })).toBeUndefined()
    expect(resolveTargetPetGrowthStage(makeView({ growth: { enabled: true, currentStageId: 's2', stages } }), { score: 5 })).toBeUndefined()
    expect(resolveTargetPetGrowthStage(makeView({ growth: { enabled: true, currentStageId: 's2', stages } }), { stageIndex: 3 })?.targetStage.id).toBe('s3')
  })

  it('auto-evolves monotonically and idempotently on companion-relationship-changed and startup sync, then stops after dispose', async () => {
    const { path, store, signal, stages } = await createGrowthStoreFixture()
    const ctx = new Context()
    activeContexts.push(ctx)
    const bridge = createRelationshipGrowthBridge({ ctx, store, signal })

    // 1. Growth disabled -> event is a safe no-op
    emitRelationshipChanged(ctx, { stageIndex: 2, score: 60 })
    await bridge.syncSnapshot({ stageIndex: 2, score: 60 })
    expect(store.view().growth.currentStageId).toBeNull()

    // 2. Enable growth with empty stages -> safe no-op
    await store.configure({ growth: { enabled: true, stages: [] } }, store.view().revision, signal)
    expect(await bridge.syncSnapshot({ stageIndex: 2, score: 60 })).toBe(0)

    // 3. Configure ordered stages and advance via Cordis event -> commits stage-1 with deterministic eventId
    await store.configure({ growth: { enabled: true, stages: [...stages], currentStageId: 'stage-0' } }, store.view().revision, signal)
    emitRelationshipChanged(ctx, { stageId: 'warming', stageIndex: 1, score: 25 })
    await vi.waitFor(() => {
      expect(store.view().growth.currentStageId).toBe('stage-1')
    })
    const revAfterStage1 = store.view().revision

    // 4. Duplicate event for stage-1 is strictly idempotent (zero revision bump)
    expect(await bridge.syncSnapshot({ stageId: 'warming', stageIndex: 1, score: 25 })).toBe(0)
    expect(store.view().revision).toBe(revAfterStage1)
    expect(store.view().growth.currentStageId).toBe('stage-1')

    // 5. Lower relationship stage event NEVER regresses the pet
    expect(await bridge.syncSnapshot({ stageId: 'acquaintance', stageIndex: 0, score: 5 })).toBe(0)
    expect(store.view().growth.currentStageId).toBe('stage-1')

    // 6. Startup/service sync from companion.relationshipSummary advances to stage-2
    provideOptionalService(ctx, 'avenloCompanion', {
      relationshipSummary: () => ({
        stageId: 'partner',
        stageLabel: '并肩搭子',
        score: 55,
        companionDays: 12,
        milestones: [{ id: 'partner-bond', achieved: true }],
      }),
    })
    expect(await bridge.syncFromCompanion()).toBe(1)
    expect(store.view().growth.currentStageId).toBe('stage-2')

    // 7. Advance to stage-3 (different appearance) -> stages pendingAppearance, and subsequent events skip while pending
    expect(await bridge.syncSnapshot({ stageId: 'soulmate', stageIndex: 3, score: 95 })).toBe(1)
    expect(store.view().pendingAppearance?.id).toBe('fish-gold')
    expect(await bridge.syncSnapshot({ stageId: 'soulmate', stageIndex: 3, score: 100 })).toBe(0)

    // Confirm stage-3 appearance and verify persisted processedGrowthEvents contains deterministic eventIds
    const confirmed = await store.confirmAppearance(store.view().pendingAppearance!.requestId, true, '', signal)
    expect(confirmed.growth.currentStageId).toBe('stage-3')
    expect(confirmed.appearance?.id).toBe('fish-gold')
    const disk: unknown = JSON.parse(readPetStatePayload(openPetCoreDb(path)) ?? '{}')
    expect(disk).toHaveProperty(['pets', 'avenlo-pet', 'processedGrowthEvents'], [
      { id: `${COMPANION_REL_STAGE_EVENT_PREFIX}stage-1`, targetStageId: 'stage-1' },
      { id: `${COMPANION_REL_STAGE_EVENT_PREFIX}stage-2`, targetStageId: 'stage-2' },
      { id: `${COMPANION_REL_STAGE_EVENT_PREFIX}stage-3`, targetStageId: 'stage-3' },
    ])

    // 8. Dispose detaches listener cleanly
    bridge.dispose()
    const revFinal = store.view().revision
    emitRelationshipChanged(ctx, { stageIndex: 4, score: 100 })
    expect(await bridge.syncSnapshot({ stageIndex: 4, score: 100 })).toBe(0)
    expect(store.view().revision).toBe(revFinal)
  })
})

describe('relationship- and feedback-modulated proactive cooldowns', () => {
  it.each([
    { score: 0, stageId: 'acquaintance', stageIndex: 0, factor: 1.15 },
    { score: 15, stageId: 'acquaintance', stageIndex: 0, factor: 1.15 },
    { score: 19, stageId: 'acquaintance', stageIndex: 0, factor: 1.15 },
    { score: 20, stageId: 'warming', stageIndex: 1, factor: 1 },
    { score: 44, stageId: 'warming', stageIndex: 1, factor: 1 },
    { score: 45, stageId: 'partner', stageIndex: 2, factor: 0.9 },
    { score: 69, stageId: 'partner', stageIndex: 2, factor: 0.9 },
    { score: 70, stageId: 'tacit', stageIndex: 3, factor: 0.82 },
    { score: 89, stageId: 'tacit', stageIndex: 3, factor: 0.82 },
    { score: 90, stageId: 'soulmate', stageIndex: 4, factor: 0.82 },
  ])('uses the $stageId timing factor at score $score', ({ score, stageId, stageIndex, factor }) => {
    const summary = buildRelationshipCadenceSignal({ summary: { score, stageId } })
    expect(computeRelationshipTimingFactor(summary)).toBe(factor)
    expect(computeRelationshipTimingFactor({ stageIndex })).toBe(factor)
    expect(computeRelationshipTimingFactor({ relationshipScore: score })).toBe(factor)
  })

  it('computes bounded [0.75, 2.0] timing factors for positive engagement and dismiss streaks', () => {
    // Undefined / empty -> 1.0 (100% backward compatible)
    expect(computeRelationshipTimingFactor(undefined)).toBe(1)
    expect(computeRelationshipTimingFactor({})).toBe(1)

    // Positive reward (-0.03 * min(3, positive)), clamped to >= 0.75
    expect(computeRelationshipTimingFactor({ relationshipScore: 30, recentPositiveCount: 2 })).toBe(0.94)
    expect(computeRelationshipTimingFactor({ relationshipScore: 30, recentPositiveCount: 9 })).toBe(0.91)
    expect(computeRelationshipTimingFactor({ relationshipScore: 95, recentPositiveCount: 3 })).toBe(0.75)

    // Dismiss backoff (+0.25 * min(4, streak)), clamped to <= 2.0
    expect(computeRelationshipTimingFactor({ recentDismissStreak: 1 })).toBe(1.25)
    expect(computeRelationshipTimingFactor({ recentDismissStreak: 2 })).toBe(1.5)
    expect(computeRelationshipTimingFactor({ recentDismissStreak: 4 })).toBe(2)
    expect(computeRelationshipTimingFactor({ relationshipScore: 5, recentDismissStreak: 4 })).toBe(2)
  })

  it('scales finite VibePolicy intervals while keeping focus-silent strictly infinite', () => {
    const silentScaled = scaleVibePolicyByRelationship(VIBE_POLICIES['focus-silent'], {
      stageIndex: 3,
      relationshipScore: 100,
      recentPositiveCount: 3,
    })
    expect(silentScaled.minGapMs).toBe(Number.POSITIVE_INFINITY)
    expect(silentScaled.kindCooldownMs).toBe(Number.POSITIVE_INFINITY)
    expect(silentScaled.ambientCheckinIdleMs).toBe(Number.POSITIVE_INFINITY)
    expect(silentScaled.healthyDailyCap).toBe(0)

    const buddyWarm = scaleVibePolicyByRelationship(VIBE_POLICIES['normal-buddy'], { relationshipScore: 95 })
    expect(buddyWarm.minGapMs).toBe(Math.round(VIBE_POLICIES['normal-buddy'].minGapMs * 0.82))
    expect(buddyWarm.kindCooldownMs).toBe(Math.round(VIBE_POLICIES['normal-buddy'].kindCooldownMs * 0.82))
    expect(buddyWarm.ambientCheckinIdleMs).toBe(Math.round(VIBE_POLICIES['normal-buddy'].ambientCheckinIdleMs * 0.82))

    const clingyBackedOff = scaleVibePolicyByRelationship(VIBE_POLICIES['chatty-clingy'], { recentDismissStreak: 4 })
    expect(clingyBackedOff.minGapMs).toBe(VIBE_POLICIES['chatty-clingy'].minGapMs * 2)
    expect(clingyBackedOff.kindCooldownMs).toBe(VIBE_POLICIES['chatty-clingy'].kindCooldownMs * 2)
    expect(clingyBackedOff.ambientCheckinIdleMs).toBe(VIBE_POLICIES['chatty-clingy'].ambientCheckinIdleMs * 2)

    // Tiny finite intervals clamp safely to >= MINUTE_MS
    const tiny = scaleVibePolicyByRelationship(
      { ...VIBE_POLICIES['chatty-clingy'], minGapMs: 60_000, kindCooldownMs: 60_000, ambientCheckinIdleMs: 60_000 },
      { relationshipScore: 95, recentPositiveCount: 3 },
    )
    expect(tiny.minGapMs).toBe(MINUTE_MS)
    expect(tiny.kindCooldownMs).toBe(MINUTE_MS)
    expect(tiny.ambientCheckinIdleMs).toBe(MINUTE_MS)
  })

  it('modulates ProactiveEngine ambient check-in cadence by relationship warmth and dismiss streaks while preserving focus-silent, hot-chat, and typing hold-off', async () => {
    const ctx = new Context()
    activeContexts.push(ctx)
    let relationshipScore = 95
    provideOptionalService(ctx, 'avenloCompanion', {
      relationshipSummary: () => ({ stageId: relationshipScore >= 90 ? 'soulmate' : 'acquaintance', score: relationshipScore }),
    })

    let now = new Date('2026-11-28T14:00:00+08:00').getTime()
    let idleMs = 5_000
    let profile = buddyProfile('chatty-clingy')
    const agent = createMockPetAgent({
      ctx,
      sessionId: SessionId('cadence-root'),
      handler: async () => ({ kind: 'text' as const, text: '喝口水歇会儿呀～' }),
    })
    const pushNotice = vi.fn(() => true)
    const engine = new ProactiveEngine({
      ctx,
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      readProfile: () => profile,
      allRootsIdle: () => true,
      resolveRootAgent: () => agent,
      isSilent: () => false,
      readDesktopPulse: () => ({
        enabled: true,
        category: 'coding',
        paused: false,
        idleMs,
        continuousCategoryMs: 10 * MINUTE_MS,
        switchCount5m: 1,
        ideTerminalPingPong5m: 0,
        sampledAt: now,
      }),
      pushNotice,
      clearNotices: vi.fn(),
    })

    // Clear daily-first-open
    expect(await engine.evaluateTick()).toBe(true)
    expect(pushNotice).toHaveBeenCalledTimes(1)

    // Under soulmate (0.82x): chatty-clingy ambientCheckinIdleMs = 10m * 0.82 = 8.2m!
    // At 8.5m elapsed, active typing (idleMs = 1_000) STILL holds off!
    now += 8.5 * MINUTE_MS
    idleMs = 1_000
    expect(await engine.evaluateTick()).toBe(false)
    expect(pushNotice).toHaveBeenCalledTimes(1)

    // At 8.5m elapsed with micro-pause (idleMs = 5_000), soulmate ambient-checkin fires earlier than default 10m!
    idleMs = 5_000
    expect(await engine.evaluateTick()).toBe(true)
    expect(pushNotice).toHaveBeenCalledTimes(2)

    // 90s hot-chat protection still suppresses after user activity even for soulmate
    engine.recordUserActivity()
    now += 60_000
    expect(await engine.evaluateTick()).toBe(false)
    expect(pushNotice).toHaveBeenCalledTimes(2)

    // Dismiss streak widens cooldown decisively: after 2 dismissals at early stage (score 5 -> 1.15 + 0.5 = 1.65x),
    // 12m is NOT enough for ambient-checkin (needs ~16.5m)
    relationshipScore = 5
    engine.recordNoticeFeedback('dismissed', { kind: 'ambient-checkin', nowMs: now })
    engine.recordNoticeFeedback('dismissed', { kind: 'ambient-checkin', nowMs: now })
    now += 12 * MINUTE_MS
    expect(await engine.evaluateTick()).toBe(false)

    // focus-silent remains strictly silent even with soulmate warmth
    relationshipScore = 100
    profile = buddyProfile('focus-silent')
    engine.syncSettings()
    now += 60 * MINUTE_MS
    expect(await engine.evaluateTick()).toBe(false)

    engine.dispose()
  })
})
