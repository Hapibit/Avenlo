import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PetBubbleAction } from '../src/desktop.ts'
import { FlowBreakTracker } from '../src/flow-break.ts'
import {
  HUNGER_THRESHOLD,
  InnerStateNoticeScheduler,
  ProactiveNoticeBudget,
  SLEEPINESS_THRESHOLD,
  THIRST_THRESHOLD,
  type AmbientAttentionGate,
} from '../src/inner-state-notices.ts'
import { ProactiveEngine, VIBE_POLICIES, type ProactivePulseView } from '../src/proactive-engine.ts'
import { readCompanionLearningHighlights } from '../src/runtime-helpers.ts'
import {
  AMBIENT_CHECKIN_FALLBACK_LINES_BY_TIER,
  buildTierBPrompt,
  formatLearningHighlightsNote,
  getAmbientCheckinFallbackLines,
  pickDigestHook,
  quickChatPair,
  resolveCompanionVoiceTier,
  type CompanionVoiceTier,
} from '../src/proactive-prompts.ts'
import { DEFAULT_PROACTIVE_CHAT_ENABLED, parseState, proactiveChatSettings, setVibePreset } from '../src/state.ts'
import { defaults as defaultPetLimits } from '../src/config.ts'
import { PetStore } from '../src/store.ts'
import type { PetProfile } from '../src/types.ts'
import { createMockPetAgent, installMockPetAuxiliaryModel } from './test-llm-mock.ts'

function baseProfile(overrides: Partial<PetProfile> = {}): PetProfile {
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
    ...overrides,
  }
}

type PushNoticeMockFn = (
  sessionId: SessionId | null,
  text: string,
  ttlMs: number,
  options?: { noticeId?: string; actions?: readonly PetBubbleAction[]; priority?: 'normal' | 'interactive' },
) => boolean

describe('proactive DaFeiYu unlock and two-tier engine', () => {
  it('unlocks night sleepiness notices unless user explicitly put pet to sleep and attaches quick-chat actions', () => {
    const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
    const scheduler = new InnerStateNoticeScheduler({
      pollIntervalMs: 0,
      quickChatActions: true,
      allRootsIdle: () => true,
      isSilent: () => false,
      proactivity: () => 80,
      clearNotices: vi.fn(),
      readCompanionState: () => ({
        sessionId: SessionId('root-1'),
        resting: 'sleep',
        userSleeping: false,
        vitals: { hunger: HUNGER_THRESHOLD, thirst: THIRST_THRESHOLD, sleepiness: SLEEPINESS_THRESHOLD },
      }),
      pushNotice,
    })

    expect(scheduler.evaluateNow()).toBe(true)
    expect(pushNotice).toHaveBeenCalledTimes(1)
    const actions = pushNotice.mock.calls[0]?.[3]?.actions
    expect(actions?.map(action => action.id)).toEqual(['voice-reply', 'quick-chat', 'sleep'])
    expect(actions?.map(action => action.sessionId)).toEqual(['root-1', 'root-1', 'root-1'])
    scheduler.dispose()
  })

  it('respects focus-silent preset, privacy blindness, removes stale templates, and emits late-night-grind with voice-reply', () => {
    let now = new Date('2026-11-25T23:45:00+08:00').getTime()
    let vibe: NonNullable<PetProfile['proactiveChat']>['vibePreset'] = 'focus-silent'
    let pulse: ProactivePulseView = {
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 1_200,
      continuousCategoryMs: 45 * 60_000,
      switchCount5m: 8,
      ideTerminalPingPong5m: 6,
      sampledAt: now,
    }
    const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
    const clearNotices = vi.fn()
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      readProfile: () => baseProfile({ proactiveChat: { enabled: true, vibePreset: vibe, dailyMaxTurns: 3, dailyMaxTokens: 1500 } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => undefined,
      isSilent: () => false,
      readDesktopPulse: () => pulse,
      pushNotice,
      clearNotices,
    })

    // focus-silent suppresses all proactive notices
    expect(engine.onDesktopPulse(pulse)).toBe(false)

    // Switching to normal-buddy + blind window still stays suppressed
    vibe = 'normal-buddy'
    pulse = { ...pulse, paused: true, pauseReason: 'privacy-vault' }
    expect(engine.onDesktopPulse(pulse)).toBe(false)

    // Removed templates (afk-welcome / ide-terminal-stuck / focus-to-video) never trigger during daytime pulses
    now = new Date('2026-11-25T14:00:00+08:00').getTime()
    pulse = { ...pulse, paused: false, category: 'coding', continuousCategoryMs: 25 * 60_000, idleMs: 20 * 60_000, sampledAt: now }
    expect(engine.onDesktopPulse(pulse)).toBe(false)
    now += 1000
    expect(engine.onDesktopPulse({ ...pulse, category: 'video', idleMs: 500, sampledAt: now })).toBe(false)
    expect(pushNotice).not.toHaveBeenCalled()

    // Safe late-night continuous grind triggers Tier A bubble with voice-reply, quick-chat, start-call
    now = new Date('2026-11-25T23:45:00+08:00').getTime()
    pulse = { ...pulse, category: 'coding', continuousCategoryMs: 45 * 60_000, idleMs: 1_200, sampledAt: now }
    expect(engine.onDesktopPulse(pulse)).toBe(true)
    expect(pushNotice).toHaveBeenCalledTimes(1)
    const actions = pushNotice.mock.calls[0]?.[3]?.actions
    expect(actions?.map(a => a.id)).toEqual(['voice-reply', 'quick-chat', 'start-call'])

    // panic-silent immediately clears active notices
    engine.onPanicSilent(true)
    expect(clearNotices).toHaveBeenCalled()
    now += 1000
    engine.dispose()
  })

  it('enables proactiveChat by default out-of-the-box, respects opt-out/focus-silent, and bounds [SKIP] against 60s retry loops', async () => {
    expect(proactiveChatSettings(baseProfile()).enabled).toBe(true)
    expect(proactiveChatSettings(baseProfile({ proactiveChat: { enabled: false, vibePreset: 'normal-buddy' } })).enabled).toBe(false)
    expect(proactiveChatSettings(baseProfile({ proactiveChat: { enabled: true, vibePreset: 'focus-silent' } })).enabled).toBe(false)

    let now = new Date('2026-11-25T10:00:00+08:00').getTime()
    const tryGenerateEphemeral = vi.fn(async () => ({ kind: 'text' as const, text: '[SKIP]' }))
    const rootAgent1 = createMockPetAgent({
      sessionId: SessionId('root-1'),
      handler: () => tryGenerateEphemeral(),
    })
    const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      readProfile: () => baseProfile({ proactiveChat: { enabled: true, vibePreset: 'normal-buddy', dailyMaxTurns: 3, dailyMaxTokens: 1500 } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => rootAgent1,
      isSilent: () => false,
      pushNotice,
      clearNotices: vi.fn(),
    })

    expect(await engine.evaluateTick()).toBe(false)
    expect(tryGenerateEphemeral).toHaveBeenCalledTimes(1)
    expect(pushNotice).not.toHaveBeenCalled()

    // 60s later `[SKIP]` must NOT re-trigger `daily-first-open`
    now += 60_000
    expect(await engine.evaluateTick()).toBe(false)
    expect(tryGenerateEphemeral).toHaveBeenCalledTimes(1)
    expect(engine.getDailyUsage().dailyTurnsUsed).toBe(1)
    engine.dispose()
  })

  it('allows uncapped proactive chats by default with voiceEnabled true and triggers neglected-3h without daily limits', async () => {
    const resolved = proactiveChatSettings(baseProfile({ proactiveChat: { enabled: true, vibePreset: 'chatty-clingy' } }))
    expect(resolved).toEqual({
      enabled: true,
      vibePreset: 'chatty-clingy',
      dailyMaxTurns: 0,
      dailyMaxTokens: 0,
      voiceEnabled: true,
      voiceHotkey: 'Alt+Space',
    })
    expect(proactiveChatSettings(baseProfile({
      proactiveChat: { enabled: true, vibePreset: 'focus-silent', voiceEnabled: true },
    })).voiceEnabled).toBe(false)

    let now = new Date('2026-11-25T10:00:00+08:00').getTime()
    const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      readProfile: () => baseProfile({ proactiveChat: { enabled: true, vibePreset: 'chatty-clingy' } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => undefined,
      isSilent: () => false,
      pushNotice,
      clearNotices: vi.fn(),
    })

    // Repeated neglected-3h triggers well above old daily caps succeed once 3h inactivity + cooldown expire
    for (let round = 0; round < 9; round++) {
      now += 3 * 60 * 60_000 + 60_000
      expect(await engine.evaluateTick()).toBe(true)
    }
    expect(pushNotice).toHaveBeenCalledTimes(9)
    expect(pushNotice.mock.calls[0]?.[3]?.actions?.map(a => a.id)).toEqual(['voice-reply', 'quick-chat', 'start-call'])
    engine.dispose()
  })

  it('recovers proactive enabled when leaving focus-silent, supports zero-session Tier B, and emits daytime ambient-checkin', async () => {
    const silentState = setVibePreset({
      revision: 1,
      enabled: true,
      boundSessionId: null,
      profile: baseProfile(),
      appearance: null,
      growth: { enabled: true, currentStageId: null, stages: [] },
      placement: { x: 0, y: 0, width: 200, height: 200 },
    } as never, 'focus-silent')
    expect(proactiveChatSettings(silentState.profile).enabled).toBe(false)
    const resumedState = setVibePreset(silentState, 'chatty-clingy')
    expect(proactiveChatSettings(resumedState.profile).enabled).toBe(true)

    const ctx = new Context()
    try {
      Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agentDefaultModel', {
        currentSelection: () => ({ provider: 'mock', model: 'chat' }),
      }])
      installMockPetAuxiliaryModel(ctx, { provider: 'mock', model: 'chat' })
      Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['llm', {
        prepareCall: async () => ({
          config: {},
          stream: async function* () {
            yield { type: 'text-delta', index: 0, text: '嗨～桌角大肥鱼冒泡打个招呼！' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      }])

      let now = new Date('2026-11-26T10:00:00+08:00').getTime()
      const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
      const engine = new ProactiveEngine({
        ctx,
        now: () => now,
        rng: () => 0.5,
        pollIntervalMs: 0,
        readProfile: () => resumedState.profile,
        allRootsIdle: () => true,
        resolveRootAgent: () => undefined,
        isSilent: () => false,
        pushNotice,
        clearNotices: vi.fn(),
      })

      // Zero open root agents still runs daily-first-open via ctx.llm + agentDefaultModel
      expect(await engine.evaluateTick()).toBe(true)
      expect(pushNotice).toHaveBeenCalledTimes(1)
      expect(pushNotice.mock.calls[0]?.[1]).toContain('冒泡打个招呼')

      // 11 minutes idle under chatty-clingy triggers daytime ambient-checkin
      now += 11 * 60_000
      expect(await engine.evaluateTick()).toBe(true)
      expect(pushNotice).toHaveBeenCalledTimes(2)
      engine.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('triggers contextual AI Tier B reactions on afk-welcome, focus-to-video, ide-terminal-stuck, and schedule-shift', async () => {
    const prompts: string[] = []
    let replyIdx = 0
    const tryGenerateEphemeral = vi.fn(async ({ prompt }: { prompt: string }) => {
      prompts.push(prompt)
      replyIdx += 1
      return { kind: 'text' as const, text: `即兴自然回复-${replyIdx}` }
    })
    let now = new Date('2026-11-26T14:00:00+08:00').getTime()
    let ambientActivity = '下午推进'
    const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
    const rootCtxAgent = createMockPetAgent({
      sessionId: SessionId('root-ctx'),
      handler: ({ prompt }) => tryGenerateEphemeral({ prompt }),
    })
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      readProfile: () => baseProfile({ proactiveChat: { enabled: true, vibePreset: 'chatty-clingy' } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => rootCtxAgent,
      isSilent: () => false,
      readAmbientNow: () => ({ activity: ambientActivity, summary: `${ambientActivity}中`, resting: 'awake' }),
      readUpcomingTodos: () => [{ text: '写完接口单测', dueAt: null }],
      pushNotice,
      clearNotices: vi.fn(),
    })

    // 1. First establish baseline ambient activity + AFK gap, then return to trigger afk-welcome
    await engine.evaluateTick()
    engine.onDesktopPulse({
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 12 * 60_000,
      continuousCategoryMs: 30 * 60_000,
      switchCount5m: 1,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    })
    now += 6 * 60_000
    engine.onDesktopPulse({
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 2_000,
      continuousCategoryMs: 30 * 60_000,
      switchCount5m: 2,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    })
    await vi.waitFor(() => { expect(pushNotice).toHaveBeenCalledTimes(2) })

    // 2. Focus -> video switch triggers focus-to-video once user pauses >= 3s
    now += 6 * 60_000
    engine.onDesktopPulse({
      enabled: true,
      category: 'video',
      paused: false,
      idleMs: 3_500,
      continuousCategoryMs: 5_000,
      switchCount5m: 2,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    })
    await vi.waitFor(() => { expect(pushNotice).toHaveBeenCalledTimes(3) })

    // 3. Coding/terminal ping-pong triggers ide-terminal-stuck during micro-pause (3s..45s)
    now += 6 * 60_000
    engine.onDesktopPulse({
      enabled: true,
      category: 'terminal',
      paused: false,
      idleMs: 3_500,
      continuousCategoryMs: 10 * 60_000,
      switchCount5m: 6,
      ideTerminalPingPong5m: 7,
      sampledAt: now,
    })
    await vi.waitFor(() => { expect(pushNotice).toHaveBeenCalledTimes(4) })

    // 4. Companion schedule transition triggers schedule-shift
    now += 6 * 60_000
    ambientActivity = '傍晚散步与晚餐'
    expect(await engine.evaluateTick()).toBe(true)
    expect(pushNotice).toHaveBeenCalledTimes(5)
    expect(prompts.some(p => p.includes('写完接口单测') && p.includes('傍晚散步与晚餐'))).toBe(true)
    expect(prompts.some(p => p.includes('刚说过（勿重复相似句式）:即兴自然回复-'))).toBe(true)
    const stuckCall = pushNotice.mock.calls[3]?.[3]?.actions
    expect(stuckCall?.[0]?.draft).toContain('卡住了')
    engine.dispose()
  })

  it('passes includeSystemContext: false on Tier B proactive calls and rotates digest hooks with 7-day per-id cooldown', async () => {
    let now = new Date('2026-11-01T10:00:00+08:00').getTime()
    const surfacedRecord: Record<string, number> = {}
    const markDigestSurfaced = vi.fn((id: string, atMs: number) => {
      surfacedRecord[id] = atMs
    })
    const prompts: string[] = []
    const tryGenerateEphemeral = vi.fn(async (input: { prompt: string; system?: string | undefined }) => {
      expect(typeof input.system).toBe('string')
      expect(input.system).toContain('严禁调用工具')
      prompts.push(input.prompt)
      return { kind: 'text' as const, text: `主动问候-${prompts.length}` }
    })
    const rootDigestAgent = createMockPetAgent({
      sessionId: SessionId('root-digest'),
      handler: ({ prompt, system }) => tryGenerateEphemeral({ prompt, system }),
    })
    const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
    const digestItems = [
      { id: 'mem-1', kind: 'promise', text: '周末去公园散步' },
      { id: 'mem-2', kind: 'topic', text: '排查语音重连问题' },
    ]
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      readProfile: () => baseProfile({ proactiveChat: { enabled: true, vibePreset: 'normal-buddy' } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => rootDigestAgent,
      isSilent: () => false,
      readMemoryDigest: () => ({ summary: '周末去公园散步', items: digestItems }),
      readSurfacedDigestIds: () => surfacedRecord,
      markDigestSurfaced,
      pushNotice,
      clearNotices: vi.fn(),
    })

    // Day 1: surfaces mem-1 with includeSystemContext: false
    expect(await engine.evaluateTick()).toBe(true)
    expect(prompts[0]).toContain('周末去公园散步')
    expect(markDigestSurfaced).toHaveBeenCalledWith('mem-1', now)

    // Day 2: mem-1 is in 7-day cooldown -> rotates to mem-2
    now += 24 * 60 * 60_000
    expect(await engine.evaluateTick()).toBe(true)
    expect(prompts[1]).toContain('排查语音重连问题')
    expect(prompts[1]).not.toContain('周末去公园散步')
    expect(markDigestSurfaced).toHaveBeenCalledWith('mem-2', now)

    // Day 3: all items hit 7-day cooldown -> pickDigestHook returns undefined; falls back to daily-first-open without repeating digest
    now += 24 * 60 * 60_000
    expect(await engine.evaluateTick()).toBe(true)
    expect(prompts[2]).not.toContain('周末去公园散步')
    expect(prompts[2]).not.toContain('排查语音重连问题')
    expect(markDigestSurfaced).toHaveBeenCalledTimes(2)

    // Day 8 (>= 7 days after Day 1): mem-1 exits cooldown and becomes eligible again
    now = new Date('2026-11-08T10:00:01+08:00').getTime()
    expect(await engine.evaluateTick()).toBe(true)
    expect(prompts[3]).toContain('周末去公园散步')
    expect(markDigestSurfaced).toHaveBeenCalledWith('mem-1', now)

    // Direct pickDigestHook unit check: all cooled returns undefined
    expect(pickDigestHook({ items: digestItems }, { 'mem-1': now, 'mem-2': now }, now + 60_000)).toBeUndefined()
    engine.dispose()
  })

  it('persists surfacedDigestIds compatibly in avenlo-core.sqlite with bounded 64-entry and 14-day pruning', async () => {
    const { closeAllPetCoreDbs, openPetCoreDb } = await import('../src/core-db-client.ts')
    const { readPetStatePayload, writePetStatePayload } = await import('../src/store-runtime-views.ts')
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-pet-digest-'))
    const path = join(dir, 'avenlo-core.sqlite')
    try {
      // Legacy pet state without surfacedDigestIds still parses cleanly
      const legacyParsed = parseState({
        format: 1,
        revision: 0,
        enabled: false,
        boundSessionId: null,
        appearance: null,
        growth: { enabled: false, currentStageId: null, stages: [] },
        processedGrowthEvents: [],
        placement: { x: 100, y: 100, width: 200, height: 200 },
      }, defaultPetLimits)
      expect(legacyParsed.surfacedDigestIds).toBeUndefined()

      // Seed pet_state without surfacedDigestIds in avenlo-core.sqlite and open PetStore
      const db = openPetCoreDb(path)
      writePetStatePayload(db, 0, JSON.stringify({
        format: 2,
        revision: 0,
        pets: { 'avenlo-pet': legacyParsed },
      }))
      db.close()

      const store = await PetStore.open(path)
      try {
        expect(store.readSurfacedDigestIds()).toEqual({})
        const now = Date.now()
        // Record an old (>14d) entry plus 70 recent entries -> pruned to <=64 newest within 14d
        await store.recordSurfacedDigest('stale-old', now - 15 * 24 * 60 * 60_000)
        expect(store.readSurfacedDigestIds(undefined, now)).toEqual({})

        for (let i = 0; i < 66; i++) {
          await store.recordSurfacedDigest(`digest-${i}`, now - (66 - i) * 1_000)
        }
        const persisted = store.readSurfacedDigestIds(undefined, now)
        expect(Object.keys(persisted)).toHaveLength(64)
        expect(persisted['digest-0']).toBeUndefined()
        expect(persisted['digest-65']).toBe(now - 1_000)

        const rawDisk = JSON.parse(readPetStatePayload(openPetCoreDb(path)) ?? '{}') as {
          pets: { 'avenlo-pet': { surfacedDigestIds?: Record<string, number> } }
        }
        expect(Object.keys(rawDisk.pets['avenlo-pet'].surfacedDigestIds ?? {})).toHaveLength(64)
      } finally {
        await store.close()
      }
    } finally {
      closeAllPetCoreDbs()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('uses streamEphemeral in zero-session fallback Tier B and aborts without Tier A fallthrough when meeting pause arrives mid-flight', async () => {
    const ctx = new Context()
    try {
      Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agentDefaultModel', {
        currentSelection: () => ({ provider: 'mock', model: 'chat' }),
      }])
      installMockPetAuxiliaryModel(ctx, { provider: 'mock', model: 'chat' })
      const streamCalls = vi.fn()
      Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['llm', {
        prepareCall: async (_cfg: unknown, signal: AbortSignal) => ({
          config: {},
          stream: (opts: { signal?: AbortSignal }) => {
            streamCalls()
            return (async function* () {
              if (signal.aborted || opts.signal?.aborted) return
              yield { type: 'text-delta', index: 0, text: '桌面临时通道也顺畅冒泡啦～' }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          },
        }),
      }])

      const now = new Date('2026-11-27T10:30:00+08:00').getTime()
      let pulse: ProactivePulseView = {
        enabled: true,
        category: 'coding',
        paused: false,
        idleMs: 1_000,
        continuousCategoryMs: 10 * 60_000,
        switchCount5m: 1,
        ideTerminalPingPong5m: 0,
        sampledAt: now,
      }
      const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
      const standaloneEngine = new ProactiveEngine({
        ctx,
        now: () => now,
        rng: () => 0.5,
        pollIntervalMs: 0,
        readProfile: () => baseProfile({ proactiveChat: { enabled: true, vibePreset: 'chatty-clingy' } }),
        allRootsIdle: () => true,
        resolveRootAgent: () => undefined,
        isSilent: () => false,
        readDesktopPulse: () => pulse,
        pushNotice,
        clearNotices: vi.fn(),
      })

      expect(await standaloneEngine.evaluateTick()).toBe(true)
      expect(streamCalls).toHaveBeenCalledTimes(1)
      expect(pushNotice).toHaveBeenCalledTimes(1)
      expect(pushNotice.mock.calls[0]?.[1]).toContain('冒泡啦')
      standaloneEngine.dispose()

      // Meeting pause arriving mid-flight during Tier B aborts Tier B and blocks Tier A next-day-digest / neglected-3h fallthrough
      const abortNoticed = vi.fn()
      const delayedPush = vi.fn<PushNoticeMockFn>(() => true)
      let enteredAbortHandler!: () => void
      const abortHandlerReady = new Promise<void>((resolve) => { enteredAbortHandler = resolve })
      const meetingAbortAgent = createMockPetAgent({
        sessionId: SessionId('root-meeting-abort'),
        handler: ({ signal }) => new Promise((resolve) => {
          enteredAbortHandler()
          signal.addEventListener('abort', () => {
            abortNoticed()
            resolve({ kind: 'unavailable' })
          }, { once: true })
        }),
      })
      const delayedEngine = new ProactiveEngine({
        now: () => now,
        rng: () => 0.5,
        pollIntervalMs: 0,
        readProfile: () => baseProfile({ proactiveChat: { enabled: true, vibePreset: 'normal-buddy' } }),
        allRootsIdle: () => true,
        resolveRootAgent: () => meetingAbortAgent,
        isSilent: () => false,
        readMemoryDigest: () => ({ summary: '待延续的记忆话题', items: [{ id: 'd-1', kind: 'promise', text: '待延续的记忆话题' }] }),
        readDesktopPulse: () => pulse,
        pushNotice: delayedPush,
        clearNotices: vi.fn(),
      })

      const tickPromise = delayedEngine.evaluateTick()
      await abortHandlerReady
      pulse = { ...pulse, category: 'meeting', paused: true, pauseReason: 'meeting-active' }
      expect(delayedEngine.onDesktopPulse(pulse)).toBe(false)
      expect(await tickPromise).toBe(false)
      expect(abortNoticed).toHaveBeenCalledTimes(1)
      expect(delayedPush).not.toHaveBeenCalled()
      delayedEngine.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('attaches direct feed/drink actions with targetSession in InnerStateNoticeScheduler', () => {
    let now = new Date('2026-11-28T10:00:00+08:00').getTime()
    const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
    let vitals = { hunger: HUNGER_THRESHOLD, thirst: 0.2, sleepiness: 0.2 }
    const scheduler = new InnerStateNoticeScheduler({
      now: () => now,
      pollIntervalMs: 0,
      quickChatActions: true,
      allRootsIdle: () => true,
      isSilent: () => false,
      proactivity: () => 80,
      clearNotices: vi.fn(),
      readCompanionState: () => ({
        sessionId: SessionId('root-inner-1'),
        resting: 'awake',
        userSleeping: false,
        vitals,
      }),
      pushNotice,
    })

    expect(scheduler.evaluateNow()).toBe(true)
    const hungerActions = pushNotice.mock.calls[0]?.[3]?.actions
    expect(hungerActions?.map(a => a.id)).toEqual(['voice-reply', 'quick-chat', 'feed'])
    expect(hungerActions?.map(a => a.sessionId)).toEqual(['root-inner-1', 'root-inner-1', 'root-inner-1'])

    now += 3 * 60 * 60_000
    vitals = { hunger: 0.1, thirst: THIRST_THRESHOLD, sleepiness: 0.2 }
    expect(scheduler.evaluateNow()).toBe(true)
    const thirstActions = pushNotice.mock.calls[1]?.[3]?.actions
    expect(thirstActions?.map(a => a.id)).toEqual(['voice-reply', 'quick-chat', 'drink'])
    expect(thirstActions?.map(a => a.sessionId)).toEqual(['root-inner-1', 'root-inner-1', 'root-inner-1'])
    scheduler.dispose()
  })

  it('injects Tier B personaContext, triggers onSyncPetAction, unlocks zero-session late-night-anger fallback, preserves hadAfkGap, and isolates lastUserInteractionAt', async () => {
    const ctx = new Context()
    try {
      Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agentDefaultModel', {
        currentSelection: () => ({ provider: 'mock', model: 'chat' }),
      }])
      installMockPetAuxiliaryModel(ctx, { provider: 'mock', model: 'chat' })
      const prompts: string[] = []
      Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['llm', {
        prepareCall: async () => ({
          config: {},
          stream: (opts: { prompt?: string; messages?: { content: unknown }[] }) => {
            if (typeof opts.prompt === 'string') prompts.push(opts.prompt)
            else if (Array.isArray(opts.messages)) prompts.push(JSON.stringify(opts.messages))
            return (async function* () {
              yield { type: 'text-delta', index: 0, text: '都这么晚啦还不睡嘛，过来歇口气！' }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          },
        }),
      }])

      let now = new Date('2026-11-28T01:45:00+08:00').getTime()
      const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
      const syncPetAction = vi.fn()
      const engine = new ProactiveEngine({
        ctx,
        now: () => now,
        rng: () => 0.2,
        pollIntervalMs: 0,
        readProfile: () => baseProfile({
          proactiveChat: { enabled: true, vibePreset: 'chatty-clingy', dailyMaxTurns: 10, dailyMaxTokens: 20_000 },
        }),
        allRootsIdle: () => true,
        resolveRootAgent: () => undefined,
        isSilent: () => false,
        readPersonaContext: () => '毒舌猫系搭子|关系阶段:老熟人|最近互动:刚刚被温柔摸了摸头',
        readCompanionSnapshot: () => ({ anger: 0.72, moodLabel: '小委屈', userSleeping: false }),
        readDesktopPulse: () => ({
          enabled: true,
          category: 'coding',
          paused: false,
          idleMs: 1_000,
          continuousCategoryMs: 45 * 60_000,
          switchCount5m: 1,
          ideTerminalPingPong5m: 0,
          sampledAt: now,
        }),
        pushNotice,
        clearNotices: vi.fn(),
        onSyncPetAction: syncPetAction,
      })

      // 1. Zero-session fallback allows late-night-anger, injects personaContext, and fires onSyncPetAction
      engine.onDesktopPulse({
        enabled: true,
        category: 'coding',
        paused: false,
        idleMs: 1_000,
        continuousCategoryMs: 45 * 60_000,
        switchCount5m: 1,
        ideTerminalPingPong5m: 0,
        sampledAt: now,
      })
      await vi.waitFor(() => {
        expect(pushNotice).toHaveBeenCalledTimes(1)
      })
      expect(prompts[0]).toContain('老熟人')
      expect(prompts[0]).toContain('刚刚被温柔摸了摸头')
      expect(syncPetAction).toHaveBeenCalledTimes(1)

      // 2. Returning from AFK while Tier B is suppressed/cooled preserves hadAfkGap until cooldown clears
      now += 20_000
      expect(engine.onDesktopPulse({
        enabled: true,
        category: 'coding',
        paused: false,
        idleMs: 16 * 60_000,
        continuousCategoryMs: 5 * 60_000,
        switchCount5m: 0,
        ideTerminalPingPong5m: 0,
        sampledAt: now,
      })).toBe(false)
      now += 10_000
      // Still within 3m chatty-clingy cooldown -> afk-welcome blocked, but hadAfkGap is NOT discarded
      expect(engine.onDesktopPulse({
        enabled: true,
        category: 'coding',
        paused: false,
        idleMs: 2_000,
        continuousCategoryMs: 1_000,
        switchCount5m: 0,
        ideTerminalPingPong5m: 0,
        sampledAt: now,
      })).toBe(false)
      expect(pushNotice).toHaveBeenCalledTimes(1)

      // Once Tier B cooldown elapses (>=5m minGapMs for chatty-clingy), preserved hadAfkGap triggers async afk-welcome
      now += 6 * 60_000
      engine.onDesktopPulse({
        enabled: true,
        category: 'coding',
        paused: false,
        idleMs: 2_000,
        continuousCategoryMs: 1_000,
        switchCount5m: 0,
        ideTerminalPingPong5m: 0,
        sampledAt: now,
      })
      await vi.waitFor(() => {
        expect(pushNotice).toHaveBeenCalledTimes(2)
      })

      // 3. Proactive checkin updates lastCheckinAt, NOT lastUserInteractionAt, so neglected-3h still triggers
      now = new Date('2026-11-28T10:00:00+08:00').getTime()
      const noFallbackEngine = new ProactiveEngine({
        now: () => now,
        rng: () => 0.1,
        pollIntervalMs: 0,
        readProfile: () => baseProfile({ proactiveChat: { enabled: true, vibePreset: 'normal-buddy' } }),
        allRootsIdle: () => true,
        resolveRootAgent: () => undefined,
        isSilent: () => false,
        readDesktopPulse: () => undefined,
        readAmbientNow: () => ({ activity: '白天写代码', resting: 'awake' }),
        pushNotice,
        clearNotices: vi.fn(),
      })
      await noFallbackEngine.evaluateTick() // schedule-shift / checkin at 10:00
      const afterCheckinCalls = pushNotice.mock.calls.length
      now += 3 * 60 * 60_000 + 5_000
      await noFallbackEngine.evaluateTick()
      expect(pushNotice.mock.calls.length).toBeGreaterThan(afterCheckinCalls)
      const lastNeglectedCall = pushNotice.mock.calls.at(-1)
      expect(lastNeglectedCall?.[3]?.noticeId).toContain('neglected-3h')

      engine.dispose()
      noFallbackEngine.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('clears hadAfkGap on recordUserActivity and expires stale AFK return flags so delayed welcome never fires', async () => {
    let now = new Date('2026-11-28T11:00:00+08:00').getTime()
    const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
    const agent = createMockPetAgent({
      sessionId: SessionId('afk-root'),
      handler: async () => ({ kind: 'text' as const, text: '欢迎回来呀！' }),
    })
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.2,
      pollIntervalMs: 0,
      readProfile: () => baseProfile({
        proactiveChat: { enabled: true, vibePreset: 'normal-buddy', dailyMaxTurns: 10, dailyMaxTokens: 20_000 },
      }),
      allRootsIdle: () => true,
      resolveRootAgent: () => agent,
      isSilent: () => false,
      pushNotice,
      clearNotices: vi.fn(),
    })

    // 1. Direct user activity clears hadAfkGap immediately so subsequent active pulse does not fire afk-welcome
    engine.onDesktopPulse({
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 15 * 60_000,
      continuousCategoryMs: 0,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    })
    engine.recordUserActivity()
    now += 5_000
    engine.onDesktopPulse({
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 1_000,
      continuousCategoryMs: 1_000,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(pushNotice).not.toHaveBeenCalled()

    // 2. Returning while cooled and staying past the return TTL expires hadAfkGap cleanly
    let tierBEnabled = false
    const expiringEngine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.2,
      pollIntervalMs: 0,
      readProfile: () => baseProfile({
        proactiveChat: { enabled: tierBEnabled, vibePreset: 'normal-buddy', dailyMaxTurns: 10, dailyMaxTokens: 20_000 },
      }),
      allRootsIdle: () => true,
      resolveRootAgent: () => agent,
      isSilent: () => false,
      pushNotice,
      clearNotices: vi.fn(),
    })
    expiringEngine.onDesktopPulse({
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 15 * 60_000,
      continuousCategoryMs: 0,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    })
    now += 10_000
    // User returns while Tier B is disabled -> records afkReturnedAt
    expiringEngine.onDesktopPulse({
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 2_000,
      continuousCategoryMs: 1_000,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    })
    // Advance beyond return expiry (> 10 minutes), re-enable Tier B -> must NOT fire stale afk-welcome
    now += 11 * 60_000
    tierBEnabled = true
    expiringEngine.onDesktopPulse({
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 2_000,
      continuousCategoryMs: 2_000,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(pushNotice).not.toHaveBeenCalled()

    // 3. Returning while silent/busy still timestamps afkReturnedAt and expires hadAfkGap cleanly once silence lifts later
    let silentNow = false
    const silentReturnEngine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.2,
      pollIntervalMs: 0,
      readProfile: () => baseProfile({
        proactiveChat: { enabled: true, vibePreset: 'normal-buddy', dailyMaxTurns: 10, dailyMaxTokens: 20_000 },
      }),
      allRootsIdle: () => true,
      resolveRootAgent: () => agent,
      isSilent: () => silentNow,
      pushNotice,
      clearNotices: vi.fn(),
    })
    silentReturnEngine.onDesktopPulse({
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 15 * 60_000,
      continuousCategoryMs: 0,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    })
    silentNow = true
    now += 10_000
    // User returns while silent -> records afkReturnedAt
    silentReturnEngine.onDesktopPulse({
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 1_500,
      continuousCategoryMs: 1_000,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    })
    // 15 minutes later silence lifts -> hadAfkGap must already be expired, no stale welcome
    now += 15 * 60_000
    silentNow = false
    silentReturnEngine.onDesktopPulse({
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 1_500,
      continuousCategoryMs: 1_000,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(pushNotice).not.toHaveBeenCalled()

    engine.dispose()
    expiringEngine.dispose()
    silentReturnEngine.dispose()
  })

  it('injects at most 2 prioritized learning highlights into next-day, afk-welcome, and ambient-checkin while honoring focus-silent and [SKIP]', async () => {
    const note = formatLearningHighlightsNote([
      { topic: '二叉树层序遍历', kind: 'explored', at: 1_000 },
      { topic: '滑动窗口右指针', title: '双指针实验台', kind: 'confused', at: 2_000 },
      { topic: '红黑树旋转', kind: 'aha', at: 3_000 },
      { topic: '滑动窗口右指针', kind: 'explored', at: 4_000 },
    ])
    expect(note).toContain('双指针实验台（滑动窗口右指针）')
    expect(note).toContain('之前卡壳未解')
    expect(note).toContain('红黑树旋转')
    expect(note).toContain('刚豁然开朗')
    expect(note).not.toContain('二叉树层序遍历')
    expect(note).toContain('绝不考核出题')
    expect(note).toContain('[SKIP]')

    const nowMs = new Date('2026-11-26T10:00:00+08:00').getTime()
    const lateNightPrompt = buildTierBPrompt({
      moment: 'late-night-anger',
      nowMs,
      learningHighlights: [{ topic: '动态规划状态转移', kind: 'confused', at: nowMs }],
    })
    expect(lateNightPrompt).not.toContain('近期共学线索:')

    const capturedPrompts: string[] = []
    let nextReply = '早呀～昨晚那个双指针如果今天想顺手再看一眼，我陪你慢点捋。'
    const tryGenerateEphemeral = vi.fn(async (input: { prompt: string }) => {
      capturedPrompts.push(input.prompt)
      return { kind: 'text' as const, text: nextReply }
    })
    const agent = createMockPetAgent({
      sessionId: SessionId('root-learn'),
      handler: ({ prompt }) => tryGenerateEphemeral({ prompt }),
    })

    let now = new Date('2026-11-26T09:30:00+08:00').getTime()
    let vibe: NonNullable<PetProfile['proactiveChat']>['vibePreset'] = 'normal-buddy'
    const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
    let highlightsError = false
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      readProfile: () => baseProfile({
        proactiveChat: { enabled: true, vibePreset: vibe, dailyMaxTurns: 10, dailyMaxTokens: 20_000 },
      }),
      allRootsIdle: () => true,
      resolveRootAgent: () => agent,
      isSilent: () => false,
      readMemoryDigest: () => ({ items: [{ id: 'd-learn', text: '双指针边界梳理' }] }),
      readLearningHighlights: () => {
        if (highlightsError) throw new Error('highlights unavailable')
        return [
          { topic: '滑动窗口右指针', kind: 'confused', at: now - 30_000 },
          { topic: '单调栈直觉', kind: 'aha', at: now - 10_000 },
          { topic: '拓扑排序', kind: 'explored', at: now - 5_000 },
        ]
      },
      pushNotice,
      clearNotices: vi.fn(),
    })

    // 1. next-day-continuation carries top-2 learning highlights (confused + aha)
    expect(await engine.evaluateTick()).toBe(true)
    expect(capturedPrompts[0]).toContain('近期共学线索:')
    expect(capturedPrompts[0]).toContain('滑动窗口右指针')
    expect(capturedPrompts[0]).toContain('单调栈直觉')
    expect(capturedPrompts[0]).not.toContain('拓扑排序')

    // 2. afk-welcome carries learning highlights and still respects model [SKIP]
    nextReply = '[SKIP]'
    now += 40 * 60_000
    engine.onDesktopPulse({
      enabled: true,
      category: 'docs',
      paused: false,
      idleMs: 12 * 60_000,
      continuousCategoryMs: 0,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    })
    now += 10_000
    engine.onDesktopPulse({
      enabled: true,
      category: 'docs',
      paused: false,
      idleMs: 1_500,
      continuousCategoryMs: 1_000,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    })
    await vi.waitFor(() => {
      expect(capturedPrompts).toHaveLength(2)
    })
    expect(capturedPrompts[1]).toContain('近期共学线索:')
    expect(capturedPrompts[1]).toContain('滑动窗口右指针')
    expect(pushNotice).toHaveBeenCalledTimes(1)

    // 3. ambient-checkin carries learning highlights and tolerates reader failure gracefully
    nextReply = '看文档看久了眨眨眼歇两秒呀～'
    engine.recordUserActivity()
    now += 2 * 60 * 60_000
    expect(await engine.evaluateTick()).toBe(true)
    expect(capturedPrompts).toHaveLength(3)
    expect(capturedPrompts[2]).toContain('近期共学线索:')

    // 4. focus-silent suppresses proactive prompts even when learning highlights exist
    vibe = 'focus-silent'
    engine.recordUserActivity()
    now += 2 * 60 * 60_000
    expect(await engine.evaluateTick()).toBe(false)
    expect(capturedPrompts).toHaveLength(3)

    // 5. throwing readLearningHighlights degrades safely without breaking proactive engine
    vibe = 'normal-buddy'
    highlightsError = true
    engine.recordUserActivity()
    now += 2 * 60 * 60_000
    expect(await engine.evaluateTick()).toBe(true)
    expect(capturedPrompts).toHaveLength(4)
    expect(capturedPrompts[3]).not.toContain('近期共学线索:')

    engine.dispose()
  })

  it('reads companion learningHighlights() without throwing and falls back cleanly to learningSignalFor()', () => {
    const ctxWithHighlights = new Context()
    const companionKey: string = 'avenloCompanion'
    const highlightsSpy = vi.fn(() => [
      { topic: '红黑树旋转', title: '平衡树', kind: 'confused', at: 2000 },
      { topic: '单调栈', kind: 'aha', at: 3000 },
      { topic: '', kind: 'explored', at: 4000 },
    ])
    ctxWithHighlights.provide(companionKey, {
      learningHighlights: highlightsSpy,
    })

    const highlights = readCompanionLearningHighlights(ctxWithHighlights, 'sess-1', 5000)
    expect(highlightsSpy).toHaveBeenCalledTimes(1)
    expect(highlights).toEqual([
      { topic: '红黑树旋转', title: '平衡树', kind: 'confused', at: 2000 },
      { topic: '单调栈', kind: 'aha', at: 3000 },
    ])

    const ctxWithSignal = new Context()
    const signalSpy = vi.fn((_sessionId: string, _nowMs: number) => ({
      topic: '二分查找',
      kind: 'explored',
      at: 4500,
    }))
    ctxWithSignal.provide(companionKey, {
      learningSignalFor: signalSpy,
    })

    const fallbackHighlights = readCompanionLearningHighlights(ctxWithSignal, 'sess-2', 5000)
    expect(signalSpy).toHaveBeenCalledWith('sess-2', 5000)
    expect(fallbackHighlights).toEqual([
      { topic: '二分查找', kind: 'explored', at: 4500 },
    ])
  })

  it('shares host attentionGate across ProactiveEngine, InnerStateNoticeScheduler, and FlowBreakTracker to prevent 0s back-to-back bubbles', async () => {
    let now = new Date('2026-11-29T10:00:00+08:00').getTime()
    const minGapMs = 20 * 60_000
    let lastAmbientAt = Number.NEGATIVE_INFINITY
    let ambientCountToday = 0
    const recordedCategories: string[] = []
    const sharedGate: AmbientAttentionGate = {
      canEmitAmbient: (_category, atMs = now, options) => {
        if (options?.silent || options?.panicSilent || options?.hasActiveCall) return false
        if (ambientCountToday >= 4) return false
        return atMs - lastAmbientAt >= minGapMs
      },
      recordAmbientEmitted: (category, atMs = now) => {
        lastAmbientAt = atMs
        ambientCountToday += 1
        recordedCategories.push(category)
      },
    }

    const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      attentionGate: () => sharedGate,
      readProfile: () => baseProfile({ proactiveChat: { enabled: true, vibePreset: 'normal-buddy' } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => undefined,
      isSilent: () => false,
      pushNotice,
      clearNotices: vi.fn(),
    })
    const innerScheduler = new InnerStateNoticeScheduler({
      now: () => now,
      pollIntervalMs: 0,
      attentionGate: () => sharedGate,
      allRootsIdle: () => true,
      isSilent: () => false,
      proactivity: () => 80,
      readCompanionState: () => ({
        sessionId: SessionId('shared-gate-s1'),
        resting: 'awake',
        vitals: { hunger: 0.85, thirst: 0.2, sleepiness: 0.2 },
      }),
      pushNotice,
      clearNotices: vi.fn(),
    })
    const flowBreak = new FlowBreakTracker({
      now: () => now,
      attentionGate: () => sharedGate,
      allRootsIdle: () => true,
      isSilent: () => false,
      proactivity: () => 80,
      pushNotice,
    })

    // 1. ProactiveEngine emits a Tier A ambient check-in and records it into shared AttentionGate
    now += 4 * 60 * 60_000
    expect(await engine.evaluateTick()).toBe(true)
    expect(pushNotice).toHaveBeenCalledTimes(1)
    expect(recordedCategories).toEqual(['neglected-3h'])

    // 2. 0s later, InnerStateNoticeScheduler and FlowBreakTracker MUST be blocked by shared AttentionGate
    expect(innerScheduler.evaluateNow()).toBe(false)
    expect(flowBreak.observeDesktopPulse({
      enabled: true,
      paused: false,
      category: 'coding',
      idleMs: 10_000,
      continuousCategoryMs: 60 * 60_000,
    }, SessionId('shared-gate-s1'))).toBe(false)
    expect(pushNotice).toHaveBeenCalledTimes(1)

    // 3. After shared minGapMs (20m), InnerStateNoticeScheduler can emit cleanly
    now += minGapMs + 1_000
    expect(innerScheduler.evaluateNow()).toBe(true)
    expect(pushNotice).toHaveBeenCalledTimes(2)
    expect(recordedCategories).toEqual(['neglected-3h', 'hunger'])

    // 4. Immediately after InnerStateNoticeScheduler emits, FlowBreakTracker is also blocked
    expect(flowBreak.observeDesktopPulse({
      enabled: true,
      paused: false,
      category: 'coding',
      idleMs: 10_000,
      continuousCategoryMs: 60 * 60_000,
    }, SessionId('shared-gate-s1'))).toBe(false)
    expect(pushNotice).toHaveBeenCalledTimes(2)

    // 5. After another minGapMs, FlowBreakTracker emits and records into shared AttentionGate
    now += minGapMs + 1_000
    expect(flowBreak.observeDesktopPulse({
      enabled: true,
      paused: false,
      category: 'coding',
      idleMs: 10_000,
      continuousCategoryMs: 60 * 60_000,
    }, SessionId('shared-gate-s1'))).toBe(true)
    expect(pushNotice).toHaveBeenCalledTimes(3)
    expect(recordedCategories).toEqual(['neglected-3h', 'hunger', 'flow-break'])

    engine.dispose()
    innerScheduler.dispose()
    flowBreak.dispose()
  })

  it('maps companion style (playfulness / cute / sass) to 4 local voice tiers and applies them immediately', async () => {
    expect(resolveCompanionVoiceTier(undefined)).toBe('playful')
    expect(resolveCompanionVoiceTier({ playfulness: 50, sass: 1, cute: 1 })).toBe('playful')
    expect(resolveCompanionVoiceTier({ playfulness: 15, sass: 0, cute: 1 })).toBe('calm')
    expect(resolveCompanionVoiceTier({ sass: 0, cute: 1 })).toBe('calm')
    expect(resolveCompanionVoiceTier({ playfulness: 85, sass: 2, cute: 1 })).toBe('sassy')
    expect(resolveCompanionVoiceTier({ sass: 2, cute: 0 })).toBe('sassy')
    expect(resolveCompanionVoiceTier({ playfulness: 50, cute: 0 })).toBe('concise')
    expect(resolveCompanionVoiceTier({ playfulness: 20, cute: 0 })).toBe('concise')
    expect(resolveCompanionVoiceTier({ playfulness: 80, cute: 2 })).toBe('playful')

    let now = new Date('2026-11-29T10:00:00+08:00').getTime()
    let currentTier: CompanionVoiceTier = 'calm'
    const innerTexts: string[] = []
    let vitals = { hunger: 0.8, thirst: 0.1, sleepiness: 0.1 }

    const innerScheduler = new InnerStateNoticeScheduler({
      now: () => now,
      pollIntervalMs: 0,
      kindCooldownMs: 0,
      voiceTier: () => currentTier,
      allRootsIdle: () => true,
      isSilent: () => false,
      proactivity: () => 80,
      readCompanionState: () => ({
        sessionId: SessionId('voice-tier-s1'),
        resting: 'awake',
        vitals,
      }),
      pushNotice: (_sid, text) => {
        innerTexts.push(text)
        return true
      },
      clearNotices: vi.fn(),
    })

    // Hunger in calm tier
    expect(innerScheduler.evaluateNow()).toBe(true)
    // Thirst in sassy tier
    now += 30 * 60_000
    currentTier = 'sassy'
    vitals = { hunger: 0.1, thirst: 0.8, sleepiness: 0.1 }
    expect(innerScheduler.evaluateNow()).toBe(true)
    // Sleepiness in concise tier
    now += 30 * 60_000
    currentTier = 'concise'
    vitals = { hunger: 0.1, thirst: 0.1, sleepiness: 0.85 }
    expect(innerScheduler.evaluateNow()).toBe(true)
    // Diary in playful tier
    now += 30 * 60_000
    currentTier = 'playful'
    expect(innerScheduler.onLifeGenerated({ sessionId: 'voice-tier-s1', kind: 'diary' })).toBe(true)

    expect(innerTexts).toEqual([
      '稍微有点饿了，方便的时候投喂一口就好。',
      '嗓子快冒烟了，好歹顺手给口水喝呗？',
      '有点困了，先睡一会儿？',
      '我刚写好了一篇小日记，要一起看看吗？',
    ])
    innerScheduler.dispose()

    // Ambient check-in fallback lines switch immediately by voice tier
    let ambientNow = new Date('2026-11-29T11:00:00+08:00').getTime()
    let ambientTier: CompanionVoiceTier = 'sassy'
    const ambientTexts: string[] = []
    const engine = new ProactiveEngine({
      now: () => ambientNow,
      rng: () => 0.5,
      pollIntervalMs: 0,
      voiceTier: () => ambientTier,
      readProfile: () => baseProfile({ proactiveChat: { enabled: true, vibePreset: 'chatty-clingy' } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => undefined,
      isSilent: () => false,
      pushNotice: (_sid, text) => {
        ambientTexts.push(text)
        return true
      },
      clearNotices: vi.fn(),
    })

    ambientNow += 30 * 60_000
    expect(await engine.evaluateTick()).toBe(true)
    expect(AMBIENT_CHECKIN_FALLBACK_LINES_BY_TIER.sassy).toContain(ambientTexts[0])

    ambientTier = 'concise'
    ambientNow += 45 * 60_000
    expect(await engine.evaluateTick()).toBe(true)
    expect(getAmbientCheckinFallbackLines('concise')).toContain(ambientTexts[1])
    engine.dispose()
  })

  it('uses gender-neutral voice-reply label ("语音回复") across quickChatPair, InnerStateNoticeScheduler, and FlowBreakTracker', () => {
    const pair = quickChatPair('测试草稿', SessionId('neutral-s1'))
    expect(pair[0]?.label).toBe('语音回复')
    expect(pair.some(action => action.label.includes('回她'))).toBe(false)

    const innerPush = vi.fn<PushNoticeMockFn>(() => true)
    const scheduler = new InnerStateNoticeScheduler({
      pollIntervalMs: 0,
      quickChatActions: true,
      allRootsIdle: () => true,
      isSilent: () => false,
      proactivity: () => 80,
      readCompanionState: () => ({
        sessionId: SessionId('neutral-s1'),
        resting: 'awake',
        vitals: { hunger: HUNGER_THRESHOLD, thirst: 0.1, sleepiness: 0.1 },
      }),
      pushNotice: innerPush,
      clearNotices: vi.fn(),
    })
    expect(scheduler.evaluateNow()).toBe(true)
    const innerActions = innerPush.mock.calls[0]?.[3]?.actions ?? []
    expect(innerActions[0]?.label).toBe('语音回复')
    expect(innerActions.some(action => action.label.includes('回她'))).toBe(false)
    scheduler.dispose()

    const flowPush = vi.fn<PushNoticeMockFn>(() => true)
    const flowBreak = new FlowBreakTracker({
      allRootsIdle: () => true,
      isSilent: () => false,
      proactivity: () => 80,
      pushNotice: flowPush,
    })
    expect(flowBreak.observeDesktopPulse({
      enabled: true,
      paused: false,
      category: 'coding',
      idleMs: 10_000,
      continuousCategoryMs: 60 * 60_000,
    }, SessionId('neutral-s1'))).toBe(true)
    const flowActions = flowPush.mock.calls[0]?.[3]?.actions ?? []
    expect(flowActions[0]?.label).toBe('语音回复')
    expect(flowActions.some(action => action.label.includes('回她'))).toBe(false)
    flowBreak.dispose()
  })

  it('routes duePromises and Reconsider 5-step gate into Tier B prompts, avoids guilt-tripping neglected-3h copy, and forwards vibe healthyDailyCap + proactivity to AttentionGate', async () => {
    const prompt = buildTierBPrompt({
      moment: 'ambient-checkin',
      petName: '大肥鱼',
      nowMs: new Date('2026-11-29T15:00:00+08:00').getTime(),
      duePromise: '周五一起看新海诚电影（约定日期：2026-12-04）',
    })
    expect(prompt).toContain('即将到期的共同约定:周五一起看新海诚电影')
    expect(prompt).toContain('五步情境审查')
    expect(prompt).toContain('严禁使用情绪勒索或愧疚话术')

    let now = new Date('2026-11-29T10:00:00+08:00').getTime()
    const seenGateOptions: Array<{ minGapMs?: number; maxDailyNotices?: number; proactivity?: number }> = []
    let proactivityValue = 10
    const gate: AmbientAttentionGate = {
      canEmitAmbient: (_category, _atMs, options) => {
        seenGateOptions.push({
          ...(options?.minGapMs === undefined ? {} : { minGapMs: options.minGapMs }),
          ...(options?.maxDailyNotices === undefined ? {} : { maxDailyNotices: options.maxDailyNotices }),
          ...(options?.proactivity === undefined ? {} : { proactivity: options.proactivity }),
        })
        if (options?.proactivity !== undefined && options.proactivity < (options.minProactivity ?? 40)) return false
        return true
      },
      recordAmbientEmitted: vi.fn(),
    }
    const notices: string[] = []
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      attentionGate: () => gate,
      readProactivity: () => proactivityValue,
      readProfile: () => baseProfile({ proactiveChat: { enabled: true, vibePreset: 'quiet-companion' } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => undefined,
      isSilent: () => false,
      pushNotice: (_sid, text) => {
        notices.push(text)
        return true
      },
      clearNotices: vi.fn(),
    })

    // Low proactivity (10 < 20) MUST suppress neglected-3h bubble instead of overriding with hardcoded 100
    now += 4 * 60 * 60_000
    expect(await engine.evaluateTick()).toBe(false)
    expect(seenGateOptions.at(-1)).toMatchObject({
      maxDailyNotices: 4,
      minGapMs: 30 * 60_000,
      proactivity: 10,
    })

    // Raising proactivity allows emission with warm non-guilt-tripping copy
    proactivityValue = 65
    expect(await engine.evaluateTick()).toBe(true)
    expect(notices).toHaveLength(1)
    expect(notices[0]).not.toContain('三个小时没理我')
    expect(notices[0]).toContain('忙了好一阵啦')
    engine.dispose()
  })

  it('prevents concurrent evaluateTick and onDesktopPulse from falling through to Tier A while a Tier B generation is in-flight', async () => {
    const now = new Date('2026-11-30T02:15:00+08:00').getTime()
    let resolveTierB: ((value: { kind: 'text'; text: string }) => void) | undefined
    const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
    const pulse: ProactivePulseView = {
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 2_000,
      continuousCategoryMs: 45 * 60_000,
      switchCount5m: 1,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    }
    const inFlightAgent = createMockPetAgent({
      sessionId: SessionId('root-inflight-r2'),
      handler: () => new Promise<{ kind: 'text'; text: string }>((resolve) => {
        resolveTierB = resolve
      }),
    })
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      readProfile: () => baseProfile({ proactiveChat: { enabled: true, vibePreset: 'normal-buddy' } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => inFlightAgent,
      isSilent: () => false,
      readDesktopPulse: () => pulse,
      pushNotice,
      clearNotices: vi.fn(),
    })

    // Start Tier B generation via evaluateTick (daily-first-open / late-night-anger)
    const firstTick = engine.evaluateTick()
    await vi.waitFor(() => {
      expect(resolveTierB).toBeDefined()
    })

    // While Tier B is in-flight, concurrent evaluateTick and late-night onDesktopPulse MUST NOT fall through to Tier A
    expect(await engine.evaluateTick()).toBe(false)
    expect(engine.onDesktopPulse(pulse)).toBe(false)
    expect(pushNotice).not.toHaveBeenCalled()

    // Resolving Tier B emits exactly 1 bubble (the Tier B result)
    resolveTierB?.({ kind: 'text', text: '两点多啦，快把电脑合上睡觉去！' })
    expect(await firstTick).toBe(true)
    expect(pushNotice).toHaveBeenCalledTimes(1)
    expect(pushNotice.mock.calls[0]?.[1]).toContain('快把电脑合上睡觉去')
    engine.dispose()
  })

  it('clears the Tier B in-flight latch when background LLM permit acquisition throws', async () => {
    let now = new Date('2026-12-01T08:00:00+08:00').getTime()
    let permitThrows = true
    const gate: AmbientAttentionGate = {
      canEmitAmbient: () => true,
      recordAmbientEmitted: () => {},
      acquireBackgroundLlmPermit: () => {
        if (permitThrows) throw new Error('arbiter offline')
        return { allowed: true, focusLevel: 'L1_ACTIVE_CHAT' as const, remainingCalls: 5, remainingTokens: 10_000, reservationId: 'res-tier-b' }
      },
      releaseBackgroundLlmPermit: () => true,
      recordBackgroundLlmUsage: () => {},
    }
    const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
    const agent = createMockPetAgent({
      sessionId: SessionId('root-permit-throw'),
      handler: async () => ({ kind: 'text' as const, text: '早上好呀，今天也一起加油！' }),
    })
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      attentionGate: () => gate,
      readProfile: () => baseProfile({ proactiveChat: { enabled: true, vibePreset: 'normal-buddy' } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => agent,
      isSilent: () => false,
      pushNotice,
      clearNotices: vi.fn(),
    })

    // A throwing permit must surface as a skipped tick rather than an unhandled rejection, and the
    // in-flight Tier B latch must be released so later ticks keep working.
    await expect(engine.evaluateTick()).resolves.toBe(false)
    expect(pushNotice).not.toHaveBeenCalled()

    permitThrows = false
    now += 25 * 60 * 60_000
    await expect(engine.evaluateTick()).resolves.toBe(true)
    expect(pushNotice).toHaveBeenCalledTimes(1)
    engine.dispose()
  })

  it('enforces policy.healthyDailyCap in standalone mode without AttentionGate, excludes [SKIP] turns, resets next day, and supports dynamic ProactiveNoticeBudget caps', async () => {
    let now = new Date('2026-12-01T08:00:00+08:00').getTime()
    let callIdx = 0
    const tryGenerateEphemeral = vi.fn(async () => {
      callIdx += 1
      // First attempt returns [SKIP]; subsequent attempts emit real bubbles
      if (callIdx === 1) return { kind: 'text' as const, text: '[SKIP]' }
      return { kind: 'text' as const, text: `温和冒泡-${callIdx}` }
    })
    const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
    const standaloneCapAgent = createMockPetAgent({
      sessionId: SessionId('standalone-cap'),
      handler: () => tryGenerateEphemeral(),
    })
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      readProfile: () => baseProfile({ proactiveChat: { enabled: true, vibePreset: 'quiet-companion' } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => standaloneCapAgent,
      isSilent: () => false,
      pushNotice,
      clearNotices: vi.fn(),
    })

    // 1. [SKIP] on daily-first-open MUST NOT consume one of quiet-companion's 4 healthy daily notices
    expect(await engine.evaluateTick()).toBe(false)
    expect(pushNotice).toHaveBeenCalledTimes(0)

    // 2. Emit 4 notices on Day 1 (quiet-companion healthyDailyCap = 4, kindCooldownMs = 2h)
    for (let i = 0; i < 4; i += 1) {
      now += 2 * 60 * 60_000 + 5 * 60_000
      expect(await engine.evaluateTick()).toBe(true)
    }
    expect(pushNotice).toHaveBeenCalledTimes(4)

    // 3. 5th eligible attempt on Day 1 (even past kindCooldownMs) MUST be blocked by healthyDailyCap = 4
    now += 3 * 60 * 60_000 + 5 * 60_000
    expect(await engine.evaluateTick()).toBe(false)
    expect(pushNotice).toHaveBeenCalledTimes(4)

    // 4. Crossing midnight into Day 2 resets the standalone daily counter cleanly
    now = new Date('2026-12-02T09:00:00+08:00').getTime()
    expect(await engine.evaluateTick()).toBe(true)
    expect(pushNotice).toHaveBeenCalledTimes(5)
    engine.dispose()

    // 5. Dynamic ProactiveNoticeBudget cap resolver tracks preset switches without POSITIVE_INFINITY
    let budgetNow = new Date('2026-12-02T10:00:00+08:00').getTime()
    let dynamicCap = 2
    const dynamicBudget = new ProactiveNoticeBudget({
      now: () => budgetNow,
      minGapMs: 5 * 60_000,
      maxDailyNotices: () => dynamicCap,
    })
    expect(dynamicBudget.canEmit(budgetNow)).toBe(true)
    dynamicBudget.recordEmit(budgetNow)
    budgetNow += 6 * 60_000
    expect(dynamicBudget.canEmit(budgetNow)).toBe(true)
    dynamicBudget.recordEmit(budgetNow)
    budgetNow += 6 * 60_000
    expect(dynamicBudget.canEmit(budgetNow)).toBe(false)
    dynamicCap = 4
    expect(dynamicBudget.canEmit(budgetNow)).toBe(true)
    dynamicCap = 0
    expect(dynamicBudget.canEmit(budgetNow)).toBe(false)
  })

  it('enforces shared dynamic ProactiveNoticeBudget cap jointly across ProactiveEngine, FlowBreakTracker, and InnerStateNoticeScheduler without AttentionGate across preset switches', async () => {
    let now = new Date('2026-12-03T09:00:00+08:00').getTime()
    let preset: 'focus-silent' | 'quiet-companion' | 'normal-buddy' = 'quiet-companion'
    const sharedBudget = new ProactiveNoticeBudget({
      now: () => now,
      minGapMs: 5 * 60_000,
      maxDailyNotices: () => VIBE_POLICIES[preset].healthyDailyCap,
    })
    const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      budget: sharedBudget,
      readProfile: () => baseProfile({ proactiveChat: { enabled: true, vibePreset: preset } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => createMockPetAgent({
        sessionId: SessionId('joint-cap-root'),
        handler: async () => ({ kind: 'text' as const, text: '抬头看看窗外呀～' }),
      }),
      isSilent: () => false,
      pushNotice,
      clearNotices: vi.fn(),
    })
    const innerScheduler = new InnerStateNoticeScheduler({
      now: () => now,
      pollIntervalMs: 0,
      budget: sharedBudget,
      allRootsIdle: () => true,
      isSilent: () => false,
      proactivity: () => 80,
      readCompanionState: () => ({
        sessionId: SessionId('joint-cap-root'),
        resting: 'awake',
        vitals: { hunger: 0.9, thirst: 0.9, sleepiness: 0.9 },
      }),
      pushNotice,
      clearNotices: vi.fn(),
    })
    const flowBreak = new FlowBreakTracker({
      now: () => now,
      budget: sharedBudget,
      allRootsIdle: () => true,
      isSilent: () => false,
      proactivity: () => 80,
      pushNotice,
    })

    // 1. InnerStateNoticeScheduler emits #1 (sleepiness) and #2 (thirst)
    expect(innerScheduler.evaluateNow()).toBe(true)
    now += 10 * 60_000
    expect(innerScheduler.evaluateNow()).toBe(true)
    expect(sharedBudget.dailyCount(now)).toBe(2)

    // 2. FlowBreakTracker emits #3 (long coding flow break during a natural 10s micro-pause)
    now += 10 * 60_000
    expect(flowBreak.observeDesktopPulse({
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 10_000,
      continuousCategoryMs: 70 * 60_000,
    }, SessionId('joint-cap-root'))).toBe(true)
    expect(sharedBudget.dailyCount(now)).toBe(3)

    // 3. ProactiveEngine emits #4, hitting quiet-companion healthyDailyCap = 4 jointly
    now += 40 * 60_000
    expect(await engine.evaluateTick()).toBe(true)
    expect(sharedBudget.dailyCount(now)).toBe(4)

    // 4. All three producers are blocked at cap = 4 even after cooldowns expire
    now += 3 * 60 * 60_000
    expect(await engine.evaluateTick()).toBe(false)
    expect(innerScheduler.evaluateNow()).toBe(false)
    expect(sharedBudget.canEmit(now)).toBe(false)

    // 5. Switching preset to normal-buddy (cap = 8) unlocks immediately; switching to focus-silent (cap = 0) re-blocks
    preset = 'normal-buddy'
    expect(sharedBudget.canEmit(now)).toBe(true)
    expect(await engine.evaluateTick()).toBe(true)
    expect(sharedBudget.dailyCount(now)).toBe(5)

    preset = 'focus-silent'
    now += 3 * 60 * 60_000
    expect(sharedBudget.canEmit(now)).toBe(false)
    expect(await engine.evaluateTick()).toBe(false)
    expect(innerScheduler.evaluateNow()).toBe(false)

    engine.dispose()
    innerScheduler.dispose()
    flowBreak.dispose()
  })

  it('keeps proactiveChatSettings and setVibePreset aligned on DEFAULT_PROACTIVE_CHAT_ENABLED', () => {
    const unconfiguredState = {
      format: 1 as const,
      revision: 1,
      enabled: true,
      boundSessionId: null,
      profile: baseProfile(),
      appearance: null,
      growth: { enabled: true, currentStageId: null, stages: [] },
      processedGrowthEvents: [],
      placement: { x: 0, y: 0, width: 200, height: 200 },
    }
    expect(proactiveChatSettings(unconfiguredState.profile).enabled).toBe(DEFAULT_PROACTIVE_CHAT_ENABLED)
    for (const preset of ['quiet-companion', 'normal-buddy', 'chatty-clingy'] as const) {
      const updated = setVibePreset(unconfiguredState, preset)
      expect(updated.profile.proactiveChat?.enabled).toBe(DEFAULT_PROACTIVE_CHAT_ENABLED)
      expect(proactiveChatSettings(updated.profile).enabled).toBe(DEFAULT_PROACTIVE_CHAT_ENABLED)
    }

    const optedOutState = {
      ...unconfiguredState,
      profile: baseProfile({ proactiveChat: { enabled: false, vibePreset: 'normal-buddy' } }),
    }
    expect(setVibePreset(optedOutState, 'quiet-companion').profile.proactiveChat?.enabled).toBe(false)
    expect(setVibePreset(optedOutState, 'focus-silent').profile.proactiveChat?.enabled).toBe(false)
  })

  it('drops late-night-anger fallback cleanly without queuing late-night-grind when Tier B aborts', async () => {
    const now = new Date('2026-12-05T03:10:00+08:00').getTime()
    let rootIdle = true
    let resolveGen!: (v: { kind: 'text'; text: string }) => void
    const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
    const tryGenerateEphemeral = vi.fn(() => new Promise<{ kind: 'text'; text: string }>((r) => { resolveGen = r }))
    const lateAbortAgent = createMockPetAgent({
      sessionId: SessionId('root-late-abort-drop'),
      handler: () => tryGenerateEphemeral(),
    })
    Object.defineProperty(lateAbortAgent, 'status', {
      get: () => (rootIdle ? 'idle' : 'running'),
      configurable: true,
    })
    const pulse: ProactivePulseView = {
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 2_000,
      continuousCategoryMs: 50 * 60_000,
      switchCount5m: 1,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    }
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.4,
      pollIntervalMs: 0,
      readProfile: () => baseProfile({
        proactiveChat: { enabled: true, vibePreset: 'normal-buddy', dailyMaxTurns: 6, dailyMaxTokens: 20_000 },
      }),
      allRootsIdle: () => rootIdle,
      resolveRootAgent: () => lateAbortAgent,
      isSilent: () => false,
      readDesktopPulse: () => pulse,
      pushNotice,
      clearNotices: vi.fn(),
    })

    try {
      engine.onDesktopPulse(pulse)
      await vi.waitFor(() => {
        expect(tryGenerateEphemeral).toHaveBeenCalledTimes(1)
      })
      rootIdle = false
      resolveGen({ kind: 'text', text: '快睡啦！' })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(pushNotice).not.toHaveBeenCalled()

      rootIdle = true
      expect(engine.replanAmbientNow({ atWorkflowBoundary: true, pulse })).toBe(0)
      expect(pushNotice).not.toHaveBeenCalled()
    } finally {
      engine.dispose()
    }
  })
})
