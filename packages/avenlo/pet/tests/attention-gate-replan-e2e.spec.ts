import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { AttentionGate } from '../../companion/src/attention-arbiter.ts'
import {
  buildLiveAmbientContext,
  dispatchReplannedAmbientQueue,
  wrapAttentionGateService,
} from '../src/ambient-replan-dispatcher.ts'
import { FlowBreakTracker } from '../src/flow-break.ts'
import {
  HUNGER_THRESHOLD,
  InnerStateNoticeScheduler,
} from '../src/inner-state-notices.ts'
import { ProactiveEngine, type ProactivePulseView } from '../src/proactive-engine.ts'
import { initialState } from '../src/state.ts'
import type { PetProfile } from '../src/types.ts'

function makeProfile(): PetProfile {
  return {
    ...initialState().profile,
    proactiveChat: {
      enabled: true,
      vibePreset: 'normal-buddy',
      dailyMaxTurns: 10,
      dailyMaxTokens: 10_000,
    },
  }
}

describe('attention-gate-replanner end-to-end pet × companion scheduling', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn()
    vi.restoreAllMocks()
  })

  it('exposes enqueueAmbient, drainAmbient, and replanAmbient through readAttentionGate wrapper without unsafe casts', () => {
    const now = Date.UTC(2026, 5, 1, 10, 0, 0)
    const realGate = new AttentionGate({
      now: () => now,
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 85,
    })

    const wrapped = wrapAttentionGateService(realGate)
    expect(wrapped).toBeDefined()
    expect(typeof wrapped?.enqueueAmbient).toBe('function')
    expect(typeof wrapped?.drainAmbient).toBe('function')
    expect(typeof wrapped?.replanAmbient).toBe('function')

    const queued = wrapped!.enqueueAmbient!({
      category: 'stretch',
      dedupeKey: 'stretch-1',
      text: '伸个懒腰吧',
      contextFingerprint: 'coding:vscode',
      requireWorkflowBoundary: true,
    })
    expect(queued?.dedupeKey).toBe('stretch-1')

    const held = wrapped!.replanAmbient!({
      fingerprint: 'coding:vscode',
      inDeepFlow: true,
      atWorkflowBoundary: false,
      nowMs: now,
    })
    expect(held?.deliver).toEqual([])
    expect(held?.held).toHaveLength(1)

    const drained = wrapped!.drainAmbient!(now)
    expect(drained).toHaveLength(1)
    expect(drained[0]?.text).toBe('伸个懒腰吧')
    expect(wrapped!.drainAmbient!(now)).toEqual([])
  })

  it('holds deferred proactive/inner-state nudges in deep flow, silently withdraws drifted items, and dispatches eligible items once a workflow boundary arrives', async () => {
    let now = new Date('2026-11-10T15:00:00+08:00').getTime()
    let rootsIdle = false
    let pulse: ProactivePulseView = {
      enabled: true,
      category: 'coding',
      processTag: 'vscode',
      paused: false,
      idleMs: 700,
      continuousCategoryMs: 55 * 60_000,
      switchCount5m: 1,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    }
    const realGate = new AttentionGate({
      now: () => now,
      minGapMs: 12 * 60_000,
      maxDailyNotices: 8,
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 85,
      defaultCandidateTtlMs: 30 * 60_000,
    })
    const wrappedGate = wrapAttentionGateService(realGate)!
    const notices: Array<{ sessionId: SessionId | null; text: string; noticeId?: string; priority?: string }> = []
    const pushNotice = vi.fn((sessionId: SessionId | null, text: string, _ttl: number, opts?: { noticeId?: string; priority?: string }) => {
      notices.push({
        sessionId,
        text,
        ...(opts?.noticeId === undefined ? {} : { noticeId: opts.noticeId }),
        ...(opts?.priority === undefined ? {} : { priority: opts.priority }),
      })
      return true
    })

    const profile = makeProfile()
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      attentionGate: wrappedGate,
      readProfile: () => profile,
      allRootsIdle: () => rootsIdle,
      resolveRootAgent: () => undefined,
      isSilent: () => false,
      readProactivity: () => 85,
      readDesktopPulse: () => pulse,
      pushNotice,
      clearNotices: vi.fn(),
    })
    cleanups.push(() => { engine.dispose() })

    // 1. User is in deep flow (busy root Session + continuous typing idleMs=700) past check-in window:
    //    must hold off immediate popups and genuinely enqueue deferred ambient candidates instead of dropping.
    now += 40 * 60_000
    pulse = { ...pulse, sampledAt: now }
    expect(await engine.evaluateTick()).toBe(false)
    expect(pushNotice).not.toHaveBeenCalled()

    // Also enqueue an earlier coding-context nudge that will drift once the user switches apps.
    const staleCodingCandidate = wrappedGate.enqueueAmbient!({
      category: 'file-hint',
      dedupeKey: 'coding-only-hint',
      text: '这个报错文件还没保存哦',
      contextFingerprint: 'coding:vscode',
      requireWorkflowBoundary: true,
      createdAt: now,
      ttlMs: 20 * 60_000,
    })
    expect(staleCodingCandidate).toBeDefined()

    // Intermediate replan check during deep flow (`atWorkflowBoundary: false`) MUST keep boundary-gated items held.
    const midFlowPlan = engine.replanAmbientNow({ atWorkflowBoundary: false, pulse })
    expect(midFlowPlan).toBe(0)
    expect(pushNotice).not.toHaveBeenCalled()

    // 2. Context drifts from `coding:vscode` to `video:chrome` before boundary -> coding-bound hints are silently withdrawn!
    //    Meanwhile a new browser-bound candidate queued in the new context survives until the turn ends.
    now += 5_000
    pulse = {
      ...pulse,
      category: 'video',
      processTag: 'chrome',
      idleMs: 5_000,
      continuousCategoryMs: 5_000,
      sampledAt: now,
    }
    wrappedGate.enqueueAmbient!({
      category: 'hydration',
      dedupeKey: 'water-break-chrome',
      sessionId: 'root-e2e',
      text: '刚切到休息页面，起来喝口温水吧',
      contextFingerprint: 'video:chrome',
      requireWorkflowBoundary: true,
      createdAt: now,
      ttlMs: 15 * 60_000,
      payload: { source: 'proactive', kind: 'hydration', actionHint: 'care' },
    })

    // 3. Explicit workflow boundary arrives (`turn/end` with `allRootsIdle = true`):
    //    stale coding items are silently withdrawn, valid `water-break-chrome` is gated + deduplicated + dispatched!
    rootsIdle = true
    const delivered = engine.onTurnEnd()
    expect(delivered).toBe(1)
    expect(notices).toHaveLength(1)
    expect(notices[0]?.text).toBe('刚切到休息页面，起来喝口温水吧')

    // Dedupe + AttentionGate emission recording: firing another boundary immediately MUST NOT double-emit!
    expect(realGate.canEmitAmbient('hydration', now, { minGapMs: 12 * 60_000 })).toBe(false)
    expect(engine.onTurnEnd()).toBe(0)
    expect(notices).toHaveLength(1)

    // Any stale coding item MUST NOT remain in AttentionGate pool.
    expect(wrappedGate.drainAmbient!(now)).toEqual([])
  })

  it('enqueues suppressed inner-state and flow-break candidates and drains them cleanly at boundary transitions', async () => {
    let now = Date.UTC(2026, 10, 12, 9, 0, 0)
    let rootsIdle = false
    let hunger = HUNGER_THRESHOLD + 0.1
    const pulse: ProactivePulseView = {
      enabled: true,
      category: 'coding',
      processTag: 'vscode',
      paused: false,
      idleMs: 500,
      continuousCategoryMs: 55 * 60_000,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    }
    const realGate = new AttentionGate({
      now: () => now,
      minGapMs: 5 * 60_000,
      maxDailyNotices: 8,
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 85,
    })
    const wrappedGate = wrapAttentionGateService(realGate)!
    const notices: string[] = []
    const pushNotice = vi.fn((_sid: SessionId | null, text: string) => {
      notices.push(text)
      return true
    })

    const innerState = new InnerStateNoticeScheduler({
      now: () => now,
      pollIntervalMs: 0,
      settleDelayMs: 0,
      attentionGate: wrappedGate,
      readDesktopPulse: () => pulse,
      allRootsIdle: () => rootsIdle,
      isSilent: () => false,
      proactivity: () => 85,
      readCompanionState: () => ({
        sessionId: brandString<SessionId>('root-inner'),
        vitals: { hunger, thirst: 0.1, sleepiness: 0.1 },
      }),
      pushNotice,
      clearNotices: vi.fn(),
    })
    const flowBreak = new FlowBreakTracker({
      now: () => now,
      idleDelayMs: 0,
      attentionGate: wrappedGate,
      allRootsIdle: () => rootsIdle,
      isSilent: () => false,
      proactivity: () => 85,
      pushNotice: (sid, text) => pushNotice(sid, text),
    })
    cleanups.push(() => {
      innerState.dispose()
      flowBreak.dispose()
    })

    // Under active typing + busy root session, flow-break & diary nudges are held and enqueued.
    flowBreak.observeDesktopPulse(pulse, brandString<SessionId>('root-inner'))
    innerState.onLifeGenerated({ sessionId: 'root-inner', kind: 'diary' })
    expect(notices).toHaveLength(0)

    const queuedBeforeBoundary = realGate.replanAmbient(buildLiveAmbientContext({
      pulse,
      sessionId: 'root-inner',
      allRootsIdle: false,
      atWorkflowBoundary: false,
      nowMs: now,
    }))
    expect(queuedBeforeBoundary.held.length).toBeGreaterThanOrEqual(2)
    expect(queuedBeforeBoundary.deliver).toEqual([])

    // Workflow boundary: roots become idle and user pauses typing (`idleMs = 5_000`) -> boundary transition delivers 1 gated notice,
    // while rate-limited siblings remain safely re-queued instead of dropped!
    rootsIdle = true
    hunger = 0.1
    const pausePulse: ProactivePulseView = { ...pulse, idleMs: 5_000, sampledAt: now }
    const emittedOnPause = flowBreak.observeDesktopPulse(pausePulse, brandString<SessionId>('root-inner'))
    expect(emittedOnPause).toBe(true)
    expect(notices).toHaveLength(1)

    // Diary candidate stayed safely preserved in AttentionGate because minGapMs blocked simultaneous second pop,
    // then once minGapMs passes and root turn settles, diary share dispatches cleanly!
    now += 6 * 60_000
    innerState.onRootTurnSettled()
    await vi.waitFor(() => {
      expect(notices).toHaveLength(2)
    })
  })

  it('preserves exact expiresAt on mid-TTL requeue and never drops unaccepted channel items under shouldDropBlocked', () => {
    const startMs = Date.UTC(2026, 5, 2, 10, 0, 0)
    let now = startMs
    const realGate = new AttentionGate({
      now: () => now,
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 85,
      minGapMs: 0,
    })
    const gate = wrapAttentionGateService(realGate)!

    const ttlMs = 10 * 60_000
    const compTtlMs = 15 * 60_000
    const expectedExpiry = startMs + compTtlMs
    gate.enqueueAmbient!({
      id: 'pet-mid-ttl-1',
      category: 'pet:flow-break',
      dedupeKey: 'pet-fb-mid',
      text: '站起来伸展一下吧',
      contextFingerprint: 'coding:vscode',
      requireWorkflowBoundary: true,
      createdAt: startMs,
      ttlMs,
    })
    gate.enqueueAmbient!({
      id: 'comp-other-1',
      category: 'companion:nudge',
      dedupeKey: 'comp-nudge-1',
      text: '要继续刚才的设计吗',
      contextFingerprint: 'coding:vscode',
      requireWorkflowBoundary: true,
      createdAt: startMs,
      ttlMs: compTtlMs,
    })

    // Advance PAST half TTL (`6m` of `10m`): old bug did `createdAt + (expiresAt - nowMs) = start + 4m < now`, killing it.
    now = startMs + 6 * 60_000
    const petLive = {
      fingerprint: 'video:chrome',
      inDeepFlow: false,
      atWorkflowBoundary: true,
    }
    // Replan ONLY Pet with shifted fingerprint (`video:chrome`): Pet item is withdrawn, Companion stays intact!
    const shiftedOutcome = dispatchReplannedAmbientQueue({
      gate,
      liveContext: petLive,
      nowMs: now,
      recentlyDispatchedKeys: new Map(),
      acceptCandidate: candidate => candidate.category.startsWith('pet:'),
      canEmitCandidate: () => true,
      shouldDropBlocked: () => true,
      emitCandidate: () => false,
    })
    expect(shiftedOutcome.withdrawnIds).toEqual(['pet-mid-ttl-1'])

    // Enqueue a fresh Pet item whose fingerprint matches, advance past half TTL,
    // and simulate blocked emission (`shouldDropBlocked: false`).
    const petStart = now
    const petExpectedExpiry = petStart + ttlMs
    gate.enqueueAmbient!({
      id: 'pet-mid-ttl-2',
      category: 'pet:hydration',
      dedupeKey: 'pet-hydro-mid',
      text: '喝口水休息一分钟',
      contextFingerprint: 'coding:vscode',
      requireWorkflowBoundary: true,
      createdAt: petStart,
      ttlMs,
    })
    now = petStart + 6 * 60_000
    const blockedOutcome = dispatchReplannedAmbientQueue({
      gate,
      liveContext: { fingerprint: 'coding:vscode', inDeepFlow: false, atWorkflowBoundary: true },
      nowMs: now,
      recentlyDispatchedKeys: new Map(),
      acceptCandidate: candidate => candidate.category.startsWith('pet:'),
      canEmitCandidate: () => false,
      shouldDropBlocked: () => false,
      emitCandidate: () => false,
    })
    expect(blockedOutcome.delivered).toBe(0)

    const drained = realGate.drainAmbient(now)
    const preservedPet = drained.find(item => item.id === 'pet-mid-ttl-2')
    const preservedComp = drained.find(item => item.id === 'comp-other-1')
    expect(preservedPet).toBeDefined()
    expect(preservedPet?.expiresAt).toBe(petExpectedExpiry)
    expect(preservedComp).toBeDefined()
    expect(preservedComp?.expiresAt).toBe(expectedExpiry)

    // Even if a custom gate returns a foreign item inside `plan.deliver` while `shouldDropBlocked` is `true`,
    // `!acceptCandidate(candidate)` MUST unconditionally return it to queue without dropping it!
    const foreignItem = preservedComp!
    const requeuedCalls: Array<{ id?: string | undefined; category: string; expiresAt?: number | undefined }> = []
    const foreignGate: NonNullable<ReturnType<typeof wrapAttentionGateService>> = {
      canEmitAmbient: () => true,
      recordAmbientEmitted: () => {},
      enqueueAmbient: (input) => {
        requeuedCalls.push({ id: input.id, category: input.category, expiresAt: input.expiresAt })
        return {
          id: input.id ?? 'requeued',
          category: input.category,
          dedupeKey: input.dedupeKey ?? input.category,
          sessionId: input.sessionId ?? null,
          text: input.text,
          createdAt: input.createdAt ?? now,
          expiresAt: input.expiresAt ?? now + (input.ttlMs ?? 60_000),
        }
      },
      replanAmbient: () => ({
        deliver: [foreignItem],
        held: [],
        withdrawn: [],
        withdrawnIds: [],
        peripheralGlowIds: [],
        decisions: [],
      }),
    }
    const crossChannelOutcome = dispatchReplannedAmbientQueue({
      gate: foreignGate,
      liveContext: { fingerprint: 'coding:vscode', inDeepFlow: false, atWorkflowBoundary: true },
      nowMs: now,
      recentlyDispatchedKeys: new Map(),
      acceptCandidate: candidate => candidate.category.startsWith('pet:'),
      canEmitCandidate: () => false,
      shouldDropBlocked: () => true,
      emitCandidate: () => false,
    })
    expect(crossChannelOutcome.delivered).toBe(0)
    expect(requeuedCalls).toEqual([{ id: 'comp-other-1', category: 'companion:nudge', expiresAt: expectedExpiry }])
  })
})
