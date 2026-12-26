import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockPetAgent } from './test-llm-mock.ts'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import { AttentionArbiter, type ProactiveDeliveryChannel } from '../../companion/src/attention-arbiter.ts'
import { closeAllPetCoreDbs } from '../src/core-db-client.ts'
import { FlowBreakTracker } from '../src/flow-break.ts'
import * as petPlugin from '../src/index.ts'
import { InnerStateNoticeScheduler, ProactiveNoticeBudget } from '../src/inner-state-notices.ts'
import { buildProactiveEventKey, createPetProactiveDeliveryBridge } from '../src/proactive-delivery-bridge.ts'
import { ProactiveEngine, type ProactivePulseView } from '../src/proactive-engine.ts'
import { initialState } from '../src/state.ts'
import type { PetProfile } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []
const tempDirs: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => {})
  closeAllPetCoreDbs()
  for (const dir of tempDirs.splice(0)) {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-pet-proactive-bridge-')) {
      throw new Error('unexpected cleanup dir')
    }
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-pet-proactive-bridge-'))
  tempDirs.push(dir)
  return dir
}

function makeProfile(overrides: Partial<PetProfile> = {}): PetProfile {
  return { ...initialState().profile, ...overrides }
}

/** Synthetic QQ delivery channel mirroring `packages/avenlo/qq/src/index.ts` + `memory-lens.ts` lease dedup. */
function createMockQqChannel(options: {
  readonly preferredTarget?: () => 'auto' | 'desktop_pet' | 'qq_owner_dm' | 'silent'
} = {}) {
  const claimedLeases = new Map<string, { surface: 'desktop_pet' | 'qq_owner_dm'; acked: boolean }>()
  const qqSent: Array<{ readonly eventKey: string; readonly category: string; readonly text: string; readonly afkMinutes: number }> = []
  const preferredTarget = options.preferredTarget ?? (() => 'auto')

  const channel: ProactiveDeliveryChannel = {
    id: 'avenlo-qq',
    async routeAndDeliver(input) {
      const target = preferredTarget()
      if (input.hasActiveVoiceCall) {
        return { delivered: false, surface: 'suppressed', eventKey: input.eventKey, reason: 'active_realtime_voice_call' }
      }
      if (target === 'silent') {
        return { delivered: false, surface: 'suppressed', eventKey: input.eventKey, reason: 'silent_delivery_target' }
      }
      if (input.focusState === 'DND_OR_CALL') {
        return { delivered: false, surface: 'suppressed', eventKey: input.eventKey, reason: 'dnd_or_screen_share_active' }
      }
      if (input.focusState === 'L0_CODING_FLOW') {
        return { delivered: false, surface: 'suppressed', eventKey: input.eventKey, reason: 'l0_coding_flow_100pct_silence' }
      }
      if (claimedLeases.has(input.eventKey)) {
        return {
          delivered: false,
          surface: 'suppressed',
          eventKey: input.eventKey,
          reason: 'already_delivered_on_sibling_surface',
        }
      }
      const awayThresholdMin = target === 'qq_owner_dm' ? 5 : 30
      const routeToQq = (
        (input.focusState === 'L2_IDLE_TRANSITION' && target === 'qq_owner_dm' && input.afkMinutes >= 5)
        || (input.focusState === 'L3_DEEP_IDLE' && target !== 'desktop_pet' && input.afkMinutes >= awayThresholdMin)
      )
      const surface = routeToQq ? 'qq_owner_dm' : 'desktop_pet'
      claimedLeases.set(input.eventKey, { surface, acked: false })
      if (surface === 'qq_owner_dm') {
        qqSent.push({
          eventKey: input.eventKey,
          category: input.category,
          text: input.text,
          afkMinutes: input.afkMinutes,
        })
        claimedLeases.set(input.eventKey, { surface, acked: true })
        return { delivered: true, surface: 'qq_owner_dm', eventKey: input.eventKey }
      }
      return { delivered: false, surface: 'desktop_pet', eventKey: input.eventKey, reason: 'routed_to_desktop_pet' }
    },
    confirmDesktopDelivery(eventKey, delivered) {
      const lease = claimedLeases.get(eventKey)
      if (!lease) return
      if (delivered) lease.acked = true
      else claimedLeases.delete(eventKey)
    },
  }

  return { channel, claimedLeases, qqSent }
}

describe('P0: Cross-device proactive delivery bridge via avenloAttentionArbiter', () => {
  it('routes at-desk -> desktop_pet, AFK -> qq_owner_dm without desktop duplicate, suppresses duplicate eventKeys & focus shields, and falls back when arbiter absent', async () => {
    let now = Date.UTC(2026, 4, 15, 6, 0, 0)
    const arbiter = new AttentionArbiter({
      now: () => now,
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 85,
    })
    cleanups.push(async () => { arbiter.dispose() })

    const qq = createMockQqChannel({ preferredTarget: () => 'auto' })
    const unregisterQq = arbiter.registerProactiveDeliveryChannel(qq.channel)
    cleanups.push(async () => { unregisterQq() })

    const desktopBubbles: Array<{ sessionId: SessionId | null; text: string }> = []
    const bridge = createPetProactiveDeliveryBridge({
      resolveArbiter: () => arbiter,
      pushDesktopBubble: (sessionId, text) => {
        desktopBubbles.push({ sessionId, text })
        return true
      },
      now: () => now,
    })
    cleanups.push(async () => { bridge.dispose() })

    // (a) At-desk (L1_ACTIVE_CHAT) -> desktop_pet bubble only, zero QQ DM, acked lease, count = 1
    arbiter.updateFocusSignal({
      desktopCategory: 'browser',
      desktopPaused: false,
      continuousMinutes: 0,
      idleMs: 0,
      lastChatActivityAt: now - 10_000,
      nowMs: now,
    })
    const atDesk = await bridge.deliver({
      source: 'inner-state',
      category: 'hunger',
      sessionId: SessionId('s-desk'),
      text: '肚子有点咕咕叫啦～',
      ttlMs: 12_000,
      eventKey: 'evt-desk-1',
      nowMs: now,
    })
    expect(atDesk).toEqual({
      delivered: true,
      surface: 'desktop_pet',
      eventKey: 'evt-desk-1',
      viaArbiter: true,
    })
    expect(desktopBubbles).toEqual([{ sessionId: SessionId('s-desk'), text: '肚子有点咕咕叫啦～' }])
    expect(qq.qqSent).toHaveLength(0)
    expect(qq.claimedLeases.get('evt-desk-1')).toEqual({ surface: 'desktop_pet', acked: true })
    expect(arbiter.ambientDailyCount(now)).toBe(1)

    // (b) AFK (L3_DEEP_IDLE, 35m idle) -> qq_owner_dm ONLY, zero stale desktop bubble duplicate
    now += 35 * 60_000
    arbiter.updateFocusSignal({
      desktopCategory: 'idle',
      desktopPaused: false,
      continuousMinutes: 35,
      idleMs: 35 * 60_000,
      lastChatActivityAt: 0,
      nowMs: now,
    })
    const awayRes = await bridge.deliver({
      source: 'proactive-engine',
      category: 'ambient-checkin',
      sessionId: SessionId('s-away'),
      text: '离桌好一阵啦，记得喝口水休息一下～',
      ttlMs: 14_000,
      eventKey: 'evt-away-1',
      nowMs: now,
    })
    expect(awayRes).toEqual({
      delivered: true,
      surface: 'qq_owner_dm',
      eventKey: 'evt-away-1',
      viaArbiter: true,
    })
    expect(qq.qqSent).toHaveLength(1)
    expect(qq.qqSent[0]).toMatchObject({ eventKey: 'evt-away-1', text: '离桌好一阵啦，记得喝口水休息一下～', afkMinutes: 35 })
    expect(desktopBubbles).toHaveLength(1) // no duplicate desktop bubble!
    expect(arbiter.ambientDailyCount(now)).toBe(2)

    // (c) Duplicate eventKey within lease is suppressed cleanly across both surfaces
    const dupRes = await bridge.deliver({
      source: 'proactive-engine',
      category: 'ambient-checkin',
      sessionId: SessionId('s-away'),
      text: '重复提醒不该双发',
      ttlMs: 14_000,
      eventKey: 'evt-away-1',
      nowMs: now + 5_000,
    })
    expect(dupRes).toEqual({
      delivered: false,
      surface: 'suppressed',
      eventKey: 'evt-away-1',
      viaArbiter: true,
      reason: 'already_delivered_on_sibling_surface',
    })
    expect(qq.qqSent).toHaveLength(1)
    expect(desktopBubbles).toHaveLength(1)

    // (d) Arbiter suppression shields: L0_CODING_FLOW, DND_OR_CALL, silent_mode
    arbiter.updateFocusSignal({ desktopCategory: 'coding', continuousMinutes: 20, idleMs: 0, nowMs: now + 10_000 })
    const flowSuppressed = await bridge.deliver({
      source: 'flow-break',
      category: 'flow-break',
      sessionId: SessionId('s-code'),
      text: '写代码时禁止打扰',
      ttlMs: 10_000,
      eventKey: 'evt-flow-1',
      nowMs: now + 10_000,
    })
    expect(flowSuppressed).toMatchObject({ delivered: false, surface: 'suppressed', reason: 'l0_coding_flow' })

    arbiter.updateFocusSignal({ desktopCategory: 'browser', inCall: true, nowMs: now + 15_000 })
    const callSuppressed = await bridge.deliver({
      source: 'inner-state',
      category: 'thirst',
      sessionId: SessionId('s-call'),
      text: '通话中禁止打扰',
      ttlMs: 10_000,
      eventKey: 'evt-call-1',
      nowMs: now + 15_000,
    })
    expect(callSuppressed).toMatchObject({ delivered: false, surface: 'suppressed', reason: 'dnd_or_call' })

    arbiter.setPanicSilent(true)
    const silentSuppressed = await bridge.deliver({
      source: 'inner-state',
      category: 'diary',
      sessionId: SessionId('s-silent'),
      text: '静默中禁止打扰',
      ttlMs: 10_000,
      eventKey: 'evt-silent-1',
      nowMs: now + 20_000,
    })
    expect(silentSuppressed).toMatchObject({ delivered: false, surface: 'suppressed', reason: 'silent_mode' })
    expect(desktopBubbles).toHaveLength(1)
    expect(qq.qqSent).toHaveLength(1)

    // (e) Graceful fallback to pushDesktopBubble ONLY when arbiter is absent
    const fallbackBubbles: string[] = []
    const fallbackBridge = createPetProactiveDeliveryBridge({
      resolveArbiter: () => undefined,
      pushDesktopBubble: (_sid, text) => { fallbackBubbles.push(text); return true },
      now: () => now,
    })
    expect(fallbackBridge.hasMountedArbiter()).toBe(false)
    const fallbackRes = await fallbackBridge.deliver({
      source: 'inner-state',
      category: 'hunger',
      sessionId: null,
      text: '无仲裁器单测兜底气泡',
      ttlMs: 10_000,
      nowMs: now,
    })
    expect(fallbackRes).toMatchObject({ delivered: true, surface: 'desktop_pet', viaArbiter: false })
    expect(fallbackBubbles).toEqual(['无仲裁器单测兜底气泡'])
    fallbackBridge.dispose()
  })

  it('wires InnerStateNoticeScheduler, FlowBreakTracker, and ProactiveEngine end-to-end without double-counting ambientDailyCount', async () => {
    let now = new Date('2026-11-20T14:00:00+08:00').getTime()
    const arbiter = new AttentionArbiter({
      now: () => now,
      minGapMs: 5 * 60_000,
      maxDailyNotices: 8,
      categoryCooldownMs: 30 * 60_000,
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 85,
    })
    cleanups.push(async () => { arbiter.dispose() })

    let preferredTarget: 'auto' | 'qq_owner_dm' = 'qq_owner_dm'
    const qq = createMockQqChannel({ preferredTarget: () => preferredTarget })
    const unregisterQq = arbiter.registerProactiveDeliveryChannel(qq.channel)
    cleanups.push(async () => { unregisterQq() })

    const desktopBubbles: string[] = []
    let currentPulse: ProactivePulseView = {
      enabled: true,
      category: 'idle',
      paused: false,
      idleMs: 12 * 60_000,
      continuousCategoryMs: 12 * 60_000,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    }
    const bridge = createPetProactiveDeliveryBridge({
      resolveArbiter: () => arbiter,
      pushDesktopBubble: (_sid, text) => { desktopBubbles.push(text); return true },
      readDesktopIdleMs: () => currentPulse.idleMs,
      now: () => now,
    })
    cleanups.push(async () => { bridge.dispose() })
    const budget = new ProactiveNoticeBudget({ now: () => now, minGapMs: 5 * 60_000, maxDailyNotices: 8 })

    // 1. InnerStateNoticeScheduler diary notice while AFK -> routes to QQ DM, ZERO desktop bubble, ambientDailyCount = 1 (not 2!)
    arbiter.updateFocusSignal({
      desktopCategory: 'idle',
      desktopPaused: false,
      continuousMinutes: 12,
      idleMs: 12 * 60_000,
      nowMs: now,
    })
    const inner = new InnerStateNoticeScheduler({
      now: () => now,
      pollIntervalMs: 0,
      budget,
      attentionGate: () => arbiter,
      allRootsIdle: () => true,
      isSilent: () => false,
      proactivity: () => 85,
      readCompanionState: () => ({ sessionId: SessionId('s-inner'), vitals: { hunger: 0.2, thirst: 0.2, sleepiness: 0.2 }, resting: 'awake' }),
      pushNotice: (_sid, text) => { desktopBubbles.push(text); return true },
      deliverNotice: input => bridge.deliver(input),
      clearNotices: () => {},
    })
    cleanups.push(async () => { inner.dispose() })

    expect(inner.onLifeGenerated({ sessionId: 's-inner', kind: 'diary' })).toBe(true)
    await inner.flushPendingDelivery()
    expect(qq.qqSent).toHaveLength(1)
    expect(qq.qqSent[0]?.category).toBe('diary')
    expect(desktopBubbles).toHaveLength(0)
    expect(arbiter.ambientDailyCount(now)).toBe(1)

    // 2. Duplicate diary trigger on the same day produces identical stable eventKey and is suppressed by lease!
    const expectedDiaryKey = buildProactiveEventKey({
      source: 'inner-state',
      category: 'diary',
      sessionId: 's-inner',
      nowMs: now,
    })
    expect(qq.qqSent[0]?.eventKey).toBe(expectedDiaryKey)
    now += 10 * 60_000
    inner.onLifeGenerated({ sessionId: 's-inner', kind: 'diary' })
    await inner.flushPendingDelivery()
    expect(qq.qqSent).toHaveLength(1)
    expect(desktopBubbles).toHaveLength(0)

    // 3. ProactiveEngine daytime ambient-checkin while AFK -> routes to QQ DM, ZERO desktop bubble, NO false ignored penalty!
    now += 35 * 60_000
    currentPulse = { ...currentPulse, idleMs: 35 * 60_000, continuousCategoryMs: 35 * 60_000, sampledAt: now }
    preferredTarget = 'auto'
    arbiter.updateFocusSignal({
      desktopCategory: 'idle',
      desktopPaused: false,
      continuousMinutes: 35,
      idleMs: 35 * 60_000,
      nowMs: now,
    })
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      budget,
      attentionGate: () => arbiter,
      readProfile: () => makeProfile({ proactiveChat: { enabled: true, vibePreset: 'chatty-clingy' } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => undefined,
      isSilent: () => false,
      readProactivity: () => 85,
      readDesktopPulse: () => currentPulse,
      pushNotice: (_sid, text) => { desktopBubbles.push(text); return true },
      deliverNotice: input => bridge.deliver(input),
      clearNotices: () => {},
    })
    cleanups.push(async () => { engine.dispose() })

    // Advance past chatty-clingy ambientCheckinIdleMs (10m)
    now += 12 * 60_000
    currentPulse = { ...currentPulse, idleMs: 47 * 60_000, continuousCategoryMs: 47 * 60_000, sampledAt: now }
    arbiter.updateFocusSignal({ desktopCategory: 'idle', continuousMinutes: 47, idleMs: 47 * 60_000, nowMs: now })
    expect(await engine.evaluateTick()).toBe(true)
    expect(qq.qqSent).toHaveLength(2)
    expect(qq.qqSent[1]?.category).toBe('ambient-checkin')
    expect(desktopBubbles).toHaveLength(0)
    expect(arbiter.ambientDailyCount(now)).toBe(2)

    // Advancing past bubble expiry must NOT penalize Pro-Memory as ignored because notice went to QQ, not desktop!
    now += 120_000
    await engine.evaluateTick()
    expect(engine.getCalibrationSnapshot('ambient-checkin').ignored).toBe(0)

    // 4. FlowBreakTracker at desk -> routes to desktop_pet, NOT QQ, ambientDailyCount = 3
    now += 20 * 60_000
    arbiter.updateFocusSignal({
      desktopCategory: 'browser',
      desktopPaused: false,
      continuousMinutes: 0,
      idleMs: 0,
      lastChatActivityAt: now - 5_000,
      nowMs: now,
    })
    const flowBreak = new FlowBreakTracker({
      now: () => now,
      allRootsIdle: () => true,
      budget,
      attentionGate: () => arbiter,
      proactivity: () => 85,
      minExternalFocusMs: 10 * 60_000,
      pushNotice: (_sid, text) => { desktopBubbles.push(text); return true },
      deliverNotice: input => bridge.deliver(input),
    })
    cleanups.push(async () => { flowBreak.dispose() })

    expect(flowBreak.observeDesktopPulse({
      enabled: true,
      paused: false,
      category: 'docs',
      idleMs: 8_000,
      continuousCategoryMs: 55 * 60_000,
    }, SessionId('s-flow'))).toBe(true)
    await flowBreak.flushPendingDelivery()
    expect(desktopBubbles).toHaveLength(1)
    expect(qq.qqSent).toHaveLength(2)
    expect(arbiter.ambientDailyCount(now)).toBe(3)
  })

  it('wires production petPlugin with late-mounted avenloAttentionArbiter and forwards desktop pulse idleMs for AFK QQ routing', async () => {
    const home = await makeTempDir()
    vi.stubEnv('DSH_HOME', home)

    const now = Date.UTC(2026, 5, 1, 8, 0, 0)
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    const pulseListeners = new Set<(snap: unknown) => void>()
    const pulseSnap: ProactivePulseView = {
      enabled: true,
      category: 'idle',
      paused: false,
      idleMs: 36 * 60_000,
      continuousCategoryMs: 36 * 60_000,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    }

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await mountAgentLoopTestHarness(ctx)

    // Provide companion + desktop pulse BEFORE petPlugin, but mount avenloAttentionArbiter AFTER petPlugin
    // to prove ctx.inject(['avenloAttentionArbiter'], ...) handles arbitrary Cordis load order cleanly.
    ctx.provide('avenloCompanion' as never, {
      silent: () => false,
      proactivity: () => 85,
      snapshot: () => ({ vitals: { current: { hunger: 0.2, thirst: 0.2, sleepiness: 0.2 } } }),
    } as never)
    ctx.provide('avenloDesktopPulse' as never, {
      current: () => pulseSnap,
      subscribe: (fn: (snap: unknown) => void) => {
        pulseListeners.add(fn)
        return () => { pulseListeners.delete(fn) }
      },
    } as never)

    await ctx.plugin(petPlugin)

    const arbiter = new AttentionArbiter({
      now: () => now,
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 85,
    })
    cleanups.push(async () => { arbiter.dispose() })
    const qq = createMockQqChannel({ preferredTarget: () => 'auto' })
    const unregisterQq = arbiter.registerProactiveDeliveryChannel(qq.channel)
    cleanups.push(async () => { unregisterQq() })

    ctx.provide('avenloAttentionArbiter' as never, arbiter as never)
    await new Promise(resolveTick => setTimeout(resolveTick, 10))

    // Pulse idleMs was pushed to the late-mounted arbiter so afkDurationMs reflects 36m AFK
    expect(arbiter.afkDurationMs(now)).toBe(36 * 60_000)

    // Emit diary life-generated event -> routed through production bridge to QQ DM!
    ctx.emit('avenlo/companion-life-generated', { sessionId: brandString<SessionId>('prod-root-1'), kind: 'diary' })
    await vi.waitFor(() => {
      expect(qq.qqSent).toHaveLength(1)
    })
    expect(qq.qqSent[0]?.category).toBe('diary')
    expect(qq.qqSent[0]?.afkMinutes).toBe(36)
  })

  it('rolls back & requeues retryable async replan/diary failures and enforces single-flight replan delivery (#82 P1-1)', async () => {
    let now = new Date('2026-11-22T15:00:00+08:00').getTime()
    const arbiter = new AttentionArbiter({
      now: () => now,
      minGapMs: 5 * 60_000,
      maxDailyNotices: 8,
      categoryCooldownMs: 30 * 60_000,
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 85,
    })
    cleanups.push(async () => { arbiter.dispose() })

    // 1. InnerStateNoticeScheduler: failed async diary delivery keeps pendingDiary, enqueues deferred retry, and delivers on next tick
    let diaryAttempts = 0
    const innerDeliver = vi.fn(async (input: { eventKey?: string; category: string }) => {
      diaryAttempts += 1
      if (diaryAttempts === 1) {
        return {
          delivered: false,
          surface: 'suppressed' as const,
          eventKey: input.eventKey ?? 'diary-1',
          viaArbiter: true,
          reason: 'gateway_disconnected',
        }
      }
      return {
        delivered: true,
        surface: 'qq_owner_dm' as const,
        eventKey: input.eventKey ?? 'diary-1',
        viaArbiter: true,
      }
    })
    const inner = new InnerStateNoticeScheduler({
      now: () => now,
      pollIntervalMs: 60_000,
      attentionGate: () => arbiter,
      allRootsIdle: () => true,
      isSilent: () => false,
      proactivity: () => 85,
      readCompanionState: () => ({ sessionId: SessionId('s-retry'), vitals: { hunger: 0.1, thirst: 0.1, sleepiness: 0.1 }, resting: 'awake' }),
      pushNotice: () => false,
      deliverNotice: innerDeliver,
      clearNotices: () => {},
    })
    cleanups.push(async () => { inner.dispose() })

    expect(inner.onLifeGenerated({ sessionId: 's-retry', kind: 'diary' })).toBe(true)
    await inner.flushPendingDelivery()
    expect(innerDeliver).toHaveBeenCalledTimes(1)
    // Failed diary MUST have been enqueued into arbiter's ambient pool for retry (not silently dropped!)
    const replannedHold = arbiter.replanAmbient({ atWorkflowBoundary: false, inDeepFlow: false, nowMs: now + 100 })
    expect(replannedHold.held.some(item => item.category === 'diary')).toBe(true)
    const replannedBoundary = arbiter.replanAmbient({ atWorkflowBoundary: true, inDeepFlow: false, nowMs: now + 100 })
    expect(replannedBoundary.deliver.some(item => item.category === 'diary')).toBe(true)
    // Put back and let InnerStateNoticeScheduler retry cleanly on wakeup
    for (const item of replannedBoundary.deliver) arbiter.enqueueAmbient(item)
    now += 2_000
    expect(inner.evaluateNow()).toBe(true)
    await inner.flushPendingDelivery()
    expect(innerDeliver).toHaveBeenCalledTimes(2)

    // 2. FlowBreakTracker: replan async failure clears dedupe key and requeues unexpired candidate for subsequent delivery
    now += 10 * 60_000
    let flowAttempts = 0
    const flowDeliver = vi.fn(async (input: { eventKey?: string }) => {
      flowAttempts += 1
      if (flowAttempts === 1) {
        return {
          delivered: false,
          surface: 'suppressed' as const,
          eventKey: input.eventKey ?? 'flow-1',
          viaArbiter: true,
          reason: 'desktop_delivery_rejected',
        }
      }
      return {
        delivered: true,
        surface: 'desktop_pet' as const,
        eventKey: input.eventKey ?? 'flow-1',
        viaArbiter: true,
      }
    })
    const flowBreak = new FlowBreakTracker({
      now: () => now,
      allRootsIdle: () => true,
      attentionGate: () => arbiter,
      proactivity: () => 85,
      minExternalFocusMs: 10 * 60_000,
      pushNotice: () => false,
      deliverNotice: flowDeliver,
    })
    cleanups.push(async () => { flowBreak.dispose() })

    // Deep flow enqueues deferred flow-break candidate (`idleMs = 500`, `continuousCategoryMs = 55m`)
    flowBreak.observeDesktopPulse({
      enabled: true, paused: false, category: 'coding', idleMs: 500, continuousCategoryMs: 55 * 60_000,
    }, SessionId('s-flow-retry'))
    // Typing pause triggers boundary replan -> first async attempt fails -> rolls back dedupe & requeues candidate!
    flowBreak.observeDesktopPulse({
      enabled: true, paused: false, category: 'coding', idleMs: 5_000, continuousCategoryMs: 5_000,
    }, SessionId('s-flow-retry'))
    await flowBreak.flushPendingDelivery()
    expect(flowDeliver).toHaveBeenCalledTimes(1)

    // Second boundary within 60s succeeds because failed dedupeKey was rolled back & candidate was requeued!
    now += 5_000
    flowBreak.observeDesktopPulse({
      enabled: true, paused: false, category: 'coding', idleMs: 500, continuousCategoryMs: 1_000,
    }, SessionId('s-flow-retry'))
    flowBreak.observeDesktopPulse({
      enabled: true, paused: false, category: 'coding', idleMs: 5_000, continuousCategoryMs: 5_000,
    }, SessionId('s-flow-retry'))
    await flowBreak.flushPendingDelivery()
    expect(flowDeliver).toHaveBeenCalledTimes(2)

    // 3. ProactiveEngine replan single-flight guard + rollback on retryable failure
    const firstDeferred = Promise.withResolvers<{
      delivered: boolean
      surface: 'desktop_pet' | 'qq_owner_dm' | 'suppressed'
      eventKey: string
      viaArbiter: boolean
      reason?: string
    }>()
    let proactiveAttempts = 0
    const proactiveDeliver = vi.fn(async (input: { eventKey?: string }) => {
      proactiveAttempts += 1
      if (proactiveAttempts === 1) return firstDeferred.promise
      return { delivered: true, surface: 'desktop_pet' as const, eventKey: input.eventKey ?? 'p-2', viaArbiter: true }
    })
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      attentionGate: () => arbiter,
      readProfile: () => makeProfile({ proactiveChat: { enabled: true, vibePreset: 'chatty-clingy' } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => undefined,
      isSilent: () => false,
      readProactivity: () => 85,
      pushNotice: () => false,
      deliverNotice: proactiveDeliver,
      clearNotices: () => {},
    })
    cleanups.push(async () => { engine.dispose() })

    now += 20 * 60_000
    arbiter.enqueueAmbient({
      id: 'cand-1',
      category: 'ambient-checkin',
      dedupeKey: 'proactive:cand-1',
      sessionId: null,
      text: '候选消息 1',
      createdAt: now,
      expiresAt: now + 30 * 60_000,
      requireWorkflowBoundary: true,
      payload: { source: 'proactive', kind: 'ambient-checkin' },
    })
    arbiter.enqueueAmbient({
      id: 'cand-2',
      category: 'neglected-3h',
      dedupeKey: 'proactive:cand-2',
      sessionId: null,
      text: '候选消息 2',
      createdAt: now,
      expiresAt: now + 30 * 60_000,
      requireWorkflowBoundary: true,
      payload: { source: 'proactive', kind: 'neglected-3h' },
    })

    // Single-flight guard dispatches ONLY 1 candidate concurrently; 2nd remains requeued
    expect(engine.replanAmbientNow({ atWorkflowBoundary: true })).toBe(1)
    expect(proactiveDeliver).toHaveBeenCalledTimes(1)

    // First fails with retryable reason -> rolls back dedupe key & requeues cand-1 alongside cand-2
    firstDeferred.resolve({
      delivered: false,
      surface: 'suppressed',
      eventKey: 'p-1',
      viaArbiter: true,
      reason: 'gateway_disconnected',
    })
    await engine.flushPendingDelivery()

    // Next replan delivers cleanly without permanent drop
    now += 1_000
    expect(engine.replanAmbientNow({ atWorkflowBoundary: true })).toBe(1)
    await engine.flushPendingDelivery()
    expect(proactiveDeliver).toHaveBeenCalledTimes(2)
  })

  it('gates awayRoutable on hasRemoteDeliveryChannel, blocks desktopDeliver during awayOnly, and uses Math.max in resolveAfkMinutes (#82 P1-2)', async () => {
    let now = new Date('2026-11-23T14:00:00+08:00').getTime()
    const arbiter = new AttentionArbiter({
      now: () => now,
      minGapMs: 5 * 60_000,
      maxDailyNotices: 8,
      categoryCooldownMs: 20 * 60_000,
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 85,
    })
    cleanups.push(async () => { arbiter.dispose() })

    expect(arbiter.hasRemoteDeliveryChannel()).toBe(false)

    const desktopBubbles: string[] = []
    const tryGenerateSpy = vi.fn(async () => ({ kind: 'text' as const, text: '不该浪费的 AFK 回复' }))
    let pulse: ProactivePulseView = {
      enabled: true,
      category: 'idle',
      paused: false,
      idleMs: 15 * 60_000,
      continuousCategoryMs: 15 * 60_000,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    }
    const bridge = createPetProactiveDeliveryBridge({
      resolveArbiter: () => arbiter,
      pushDesktopBubble: (_sid, text) => { desktopBubbles.push(text); return true },
      readDesktopIdleMs: () => pulse.idleMs,
      now: () => now,
    })
    cleanups.push(async () => { bridge.dispose() })

    const fakeAgent = createMockPetAgent({
      sessionId: SessionId('s-away-gate'),
      handler: () => tryGenerateSpy(),
    })

    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      attentionGate: () => arbiter,
      readProfile: () => makeProfile({ proactiveChat: { enabled: true, vibePreset: 'chatty-clingy' } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => fakeAgent,
      isSilent: () => false,
      readProactivity: () => 85,
      readDesktopPulse: () => pulse,
      pushNotice: (_sid, text) => { desktopBubbles.push(text); return true },
      deliverNotice: input => bridge.deliver(input),
      clearNotices: () => {},
    })
    cleanups.push(async () => { engine.dispose() })

    // Prime greetedFirstOpenDay at desk first so only ambient-checkin (step 6) is eligible later
    pulse = { ...pulse, category: 'browser', idleMs: 5_000, continuousCategoryMs: 5_000, sampledAt: now }
    arbiter.updateFocusSignal({ desktopCategory: 'browser', idleMs: 5_000, continuousMinutes: 0, nowMs: now })
    await engine.evaluateTick()
    expect(desktopBubbles).toHaveLength(1)
    tryGenerateSpy.mockClear()
    desktopBubbles.length = 0

    // 1. User goes AFK (15m) with NO remote delivery channel mounted -> awayRoutable MUST stay false (0 LLM calls, 0 bubbles!)
    now += 15 * 60_000
    pulse = { ...pulse, category: 'idle', idleMs: 15 * 60_000, continuousCategoryMs: 15 * 60_000, sampledAt: now }
    arbiter.updateFocusSignal({ desktopCategory: 'idle', idleMs: 15 * 60_000, continuousMinutes: 15, nowMs: now })
    expect(await engine.evaluateTick()).toBe(false)
    expect(tryGenerateSpy).not.toHaveBeenCalled()
    expect(desktopBubbles).toHaveLength(0)

    // 2. Mount QQ channel targeting `desktop_pet` only -> awayOnly blocks desktopDeliver fallback (0 bubbles, 0 ignored penalty!)
    let targetMode: 'desktop_pet' | 'auto' = 'desktop_pet'
    const qq = createMockQqChannel({ preferredTarget: () => targetMode })
    const unregisterQq = arbiter.registerProactiveDeliveryChannel(qq.channel)
    cleanups.push(async () => { unregisterQq() })
    expect(arbiter.hasRemoteDeliveryChannel()).toBe(true)
    expect(bridge.hasRemoteDeliveryChannel()).toBe(true)

    const blockedAway = await bridge.deliver({
      source: 'proactive-engine',
      category: 'ambient-checkin',
      sessionId: SessionId('s-away-gate'),
      text: '空房间不该弹气泡',
      ttlMs: 14_000,
      eventKey: 'evt-away-only-desktop-blocked',
      nowMs: now,
      awayOnly: true,
    })
    expect(blockedAway).toMatchObject({
      delivered: false,
      surface: 'suppressed',
      reason: 'desktop_delivery_rejected',
    })
    expect(desktopBubbles).toHaveLength(0)
    expect(qq.claimedLeases.has('evt-away-only-desktop-blocked')).toBe(false) // lease released cleanly!

    // 3. Stale small arbiter afkDurationMs (< 60s) must NOT mask fresh 35m readDesktopIdleMs in resolveAfkMinutes (Math.max)
    targetMode = 'auto'
    now += 20 * 60_000
    pulse = { ...pulse, category: 'idle', idleMs: 35 * 60_000, continuousCategoryMs: 35 * 60_000, sampledAt: now }
    arbiter.updateFocusSignal({ desktopCategory: 'idle', idleMs: 15_000, continuousMinutes: 6, nowMs: now })
    expect(arbiter.getFocusLevel(now)).toBe('L3_DEEP_IDLE')
    expect(arbiter.afkDurationMs(now)).toBe(6 * 60_000)

    const awayFreshRes = await bridge.deliver({
      source: 'proactive-engine',
      category: 'ambient-checkin',
      sessionId: SessionId('s-away-gate'),
      text: '已离开 35 分钟，发 QQ 提醒～',
      ttlMs: 14_000,
      eventKey: 'evt-away-math-max',
      nowMs: now,
      awayOnly: true,
    })
    expect(awayFreshRes).toEqual({
      delivered: true,
      surface: 'qq_owner_dm',
      eventKey: 'evt-away-math-max',
      viaArbiter: true,
    })
    expect(qq.qqSent.at(-1)?.afkMinutes).toBe(35)
    expect(desktopBubbles).toHaveLength(0)
  })
})
