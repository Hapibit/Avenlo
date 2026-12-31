import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { AttentionArbiter } from '../../companion/src/attention-arbiter.ts'
import type { AmbientAttentionGate } from '../src/ambient-replan-dispatcher.ts'
import { LEGACY_PET_ID } from '../src/collection.ts'
import { closeAllPetCoreDbs, openPetCoreDb } from '../src/core-db-client.ts'
import { InnerStateNoticeScheduler } from '../src/inner-state-notices.ts'
import { PLAYBACK_NON_TERMINAL_SAFETY_TTL_MS, PlaybackStore } from '../src/playback.ts'
import { createPetProactiveDeliveryBridge } from '../src/proactive-delivery-bridge.ts'
import { ProactiveEngine } from '../src/proactive-engine.ts'
import { createWatchViewStream } from '../src/remote-whisper-stream.ts'
import { initialState } from '../src/state.ts'
import { PetStore } from '../src/store.ts'
import { PENDING_APPEARANCE_TIMEOUT_MS } from '../src/store-mutations.ts'
import { PetRefreshController, REFRESH_FAILURE_COOLDOWN_MS } from '../src/store-persistence.ts'
import { readPetStatePayload, writePetStatePayload } from '../src/store-runtime-views.ts'
import type { PetCommandId, PetProfile } from '../src/types.ts'
import {
  arbitrateWork,
  arbitrateWorkSessions,
  DESKTOP_PULSE_WORK_SESSION_ID,
  WORK_PULSE_KEEP_MS,
  WORK_WAITING_KEEP_MS,
  type PetWorkEntry,
} from '../src/work.ts'
import { installMockPetAuxiliaryModel } from './test-llm-mock.ts'

const tempDirs: string[] = []
const cleanups: (() => Promise<void>)[] = []
const signal = () => new AbortController().signal
const session = SessionId('freeze-recovery-root')

const manifest = (id = 'fish', version = '1') => JSON.stringify({
  id,
  version,
  actions: [
    { name: 'idle', file: 'idle.webm', role: 'idle' },
    { name: 'wave', file: 'wave.webm', role: 'action' },
  ],
})
const syntheticFiles = () => ['idle.webm', 'wave.webm'].map(path => ({
  path,
  dataBase64: Buffer.from(`synthetic-${path}`).toString('base64'),
}))

function makeProfile(overrides: Partial<PetProfile> = {}): PetProfile {
  return { ...initialState().profile, ...overrides }
}

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-pet-freeze-'))
  tempDirs.push(dir)
  return dir
}

async function openReadyStore(): Promise<{ dir: string; dbPath: string; store: PetStore }> {
  const dir = await makeTempDir()
  const dbPath = join(dir, 'avenlo-core.sqlite')
  const store = await PetStore.open(dbPath)
  cleanups.push(() => store.close())
  const pending = await store.importAppearance(manifest(), syntheticFiles(), store.view().revision, signal())
  if (pending.pendingAppearance === null) throw new Error('expected pendingAppearance')
  await store.confirmAppearance(pending.pendingAppearance.requestId, true, '', signal())
  await store.configure({ enabled: true, boundSessionId: session }, store.view().revision, signal())
  store.rendererReady(session, store.view().renderer.generation)
  return { dir, dbPath, store }
}

class FixedReplyAdapter extends LlmAdapter {
  constructor(private readonly reply: string) { super() }
  override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: this.reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class HangOnceAdapter extends LlmAdapter {
  calls = 0
  override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls += 1
    if (this.calls === 1) {
      await new Promise<void>(() => {})
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '超时恢复后的早安问候～' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch((error: unknown) => { console.warn('freeze test cleanup warning:', error) })
  }
  closeAllPetCoreDbs()
  for (const dir of tempDirs.splice(0)) {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-pet-freeze-')) {
      throw new Error('unexpected cleanup directory')
    }
    await rm(dir, { recursive: true, force: true })
  }
})

describe('Host pet freeze recovery regressions', () => {
  it('expires stalled waiting and stale desktop-pulse work entries in arbitrateWork and PetWorkTracker', async () => {
    const baseNow = 500_000
    const entries = new Map<string, PetWorkEntry>([
      ['blocked-session', { state: 'waiting', task: '等待确认', updatedAt: baseNow - WORK_WAITING_KEEP_MS - 1 }],
      [DESKTOP_PULSE_WORK_SESSION_ID, { state: 'working', task: '陪你写代码', updatedAt: baseNow - WORK_PULSE_KEEP_MS - 1 }],
      ['active-session', { state: 'working', task: '运行测试', updatedAt: baseNow - WORK_PULSE_KEEP_MS - 1 }],
    ])
    expect(arbitrateWork(entries, baseNow)).toEqual({ state: 'working', task: '运行测试' })
    expect(arbitrateWorkSessions(entries, baseNow).map(item => item.sessionId)).toEqual(['active-session'])

    const dir = await makeTempDir()
    const store = await PetStore.open(join(dir, 'avenlo-core.sqlite'))
    cleanups.push(() => store.close())
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })

    let notifications = 0
    const off = store.subscribePet(LEGACY_PET_ID, () => { notifications += 1 })
    cleanups.push(async () => { off() })

    store.setWork('s-wait', 'waiting', '审批阻塞')
    expect(store.view().work).toEqual({ state: 'waiting', task: '审批阻塞' })
    const beforeWaitExpire = notifications
    await vi.advanceTimersByTimeAsync(WORK_WAITING_KEEP_MS + 5)
    expect(notifications).toBeGreaterThan(beforeWaitExpire)
    expect(store.view().work).toEqual({ state: 'idle', task: null })

    store.setWork(DESKTOP_PULSE_WORK_SESSION_ID, 'thinking', '陪你看视频')
    expect(store.view().work).toEqual({ state: 'thinking', task: '陪你看视频' })
    await vi.advanceTimersByTimeAsync(WORK_PULSE_KEEP_MS + 5)
    expect(store.view().work).toEqual({ state: 'idle', task: null })
  })

  it('expires stranded runtime.pending after timeout and clears it on prior-generation detach race', async () => {
    const { store } = await openReadyStore()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })

    const staged = await store.importAppearance(manifest('candidate-timeout'), syntheticFiles(), store.view().revision, signal())
    expect(staged.pendingAppearance?.id).toBe('candidate-timeout')
    expect(staged.renderer.ready).toBe(false)

    await vi.advanceTimersByTimeAsync(PENDING_APPEARANCE_TIMEOUT_MS + 5)
    const recovered = store.view()
    expect(recovered.pendingAppearance).toBeNull()
    expect(recovered.renderer.generation).toBeGreaterThan(staged.renderer.generation)
    const readyAgain = store.rendererReady(session, recovered.renderer.generation)
    expect(readyAgain.renderer.ready).toBe(true)

    const genBeforeSecondStage = readyAgain.renderer.generation
    const secondStaged = await store.importAppearance(manifest('candidate-detach-race'), syntheticFiles(), readyAgain.revision, signal())
    expect(secondStaged.pendingAppearance?.id).toBe('candidate-detach-race')
    expect(secondStaged.renderer.generation).toBe(genBeforeSecondStage + 1)

    const detached = store.rendererDetached(genBeforeSecondStage)
    expect(detached.pendingAppearance).toBeNull()
    expect(detached.renderer.generation).toBeGreaterThan(secondStaged.renderer.generation)
    expect(store.rendererReady(session, detached.renderer.generation).renderer.ready).toBe(true)
  })

  it('clears dead-generation command and userSleeping on invalidate and sweeps expired non-terminal playback records', async () => {
    const { store } = await openReadyStore()
    expect(store.recordPetInteraction(LEGACY_PET_ID, 'sleep')).toBe(true)
    expect(store.isUserSleeping()).toBe(true)

    const view = store.view()
    if (view.appearance === null) throw new Error('expected appearance')
    const cmd = store.play(session, 'wave', view.appearance.revision, brandString<PetCommandId>('zombie-cmd'))
    expect(store.view().command?.status).toBe('accepted')

    const waitPromise = store.waitForCommand(cmd, signal())
    const detached = store.rendererDetached(view.renderer.generation)
    expect(detached.command).toBeNull()
    expect(store.isUserSleeping()).toBe(false)
    expect(await waitPromise).toMatchObject({
      status: 'cancelled',
      reason: 'renderer-invalidated',
      rendererTerminalReported: false,
    })

    let now = 1_000
    const playback = new PlaybackStore({ now: () => now, keepMs: 60_000, maxRecords: 4 })
    cleanups.push(async () => { playback.dispose() })
    const active = playback.create({
      petId: LEGACY_PET_ID,
      sessionId: session,
      commandId: brandString<PetCommandId>('ttl-cmd'),
      name: 'wave',
      appearanceRevision: 1,
      rendererGeneration: 1,
    })
    now += 60_000
    playback.sweep()
    expect(playback.get(active)?.status).toBe('accepted')

    const cancelledZombie = playback.create({
      petId: brandString<typeof LEGACY_PET_ID>('pet-zombie-cancel'),
      sessionId: session,
      commandId: brandString<PetCommandId>('ttl-cancel-cmd'),
      name: 'wave',
      appearanceRevision: 1,
      rendererGeneration: 1,
    })
    playback.requestCancel(cancelledZombie, 'renderer-stalled')
    now += PLAYBACK_NON_TERMINAL_SAFETY_TTL_MS
    playback.sweep()
    expect(playback.get(cancelledZombie)).toBeUndefined()
    // Uncancelled active playback survives moderate idle windows and sweeps after the 30-min cap
    expect(playback.get(active)?.status).toBe('accepted')

    now += 30 * 60_000
    playback.sweep()
    expect(playback.get(active)).toBeUndefined()
  })

  it('re-arms expiry on completed session-backed whispers so pushSilentNotice unblocks automatically', async () => {
    const dir = await makeTempDir()
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['freeze-whisper'], new FixedReplyAdapter('会话碎碎念'))
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('freeze-whisper-root'), { provider: 'freeze-whisper', model: 'freeze-whisper' })

    const store = await PetStore.open(join(dir, 'avenlo-core.sqlite'))
    cleanups.push(() => store.close())
    const offs = [
      ctx.on('agent/inbox/claimed', ({ agent: src, message, turn }) => { store.observeWhisperClaim(src, message, turn) }, { global: true }),
      ctx.on('agent/inbox/discarded', ({ agent: src, message }) => { store.observeWhisperDiscard(src, message) }, { global: true }),
      ctx.on('agent/disposed', ({ agent: src }) => { store.observeWhisperAgentDisposed(src) }, { global: true }),
      ctx.on('session/event', (sess, event) => { store.observeWhisperSessionEvent(sess, event) }, { global: true }),
    ]
    cleanups.push(async () => { for (const off of offs) off() })

    const pending = await store.importAppearance(manifest(), syntheticFiles(), 0, signal())
    if (pending.pendingAppearance === null) throw new Error('expected pendingAppearance')
    await store.confirmAppearance(pending.pendingAppearance.requestId, true, '', signal())
    await store.configure({ enabled: true }, store.view().revision, signal())
    store.rendererReadyFor(LEGACY_PET_ID, null, store.view().renderer.generation)

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const input = createUserMessage({
      source: { kind: 'avenlo-pet-whisper', sessionId: agent.session.id, petId: LEGACY_PET_ID, requestId: 'session-whisper-1' },
      content: [{ type: 'text', text: '说一句简短碎碎念' }],
    })
    store.beginWhisperFor(LEGACY_PET_ID, agent, 'session-whisper-1', input, Date.now() + 60_000, signal())
    agent.followup(input)
    await agent.whenIdle()

    expect(store.whisperFor(LEGACY_PET_ID)?.text).toBe('会话碎碎念')
    expect(store.pushSilentNotice(null, '阻塞期间的静默通知', 6_000)).toBe(false)

    await vi.advanceTimersByTimeAsync(15_005)
    expect(store.whisperFor(LEGACY_PET_ID)).toBeNull()
    expect(store.pushSilentNotice(null, '过期后可正常投递的通知', 6_000)).toBe(true)
    expect(store.whisperFor(LEGACY_PET_ID)?.text).toBe('过期后可正常投递的通知')
  })

  it('recovers EventDrivenWakeupController after voice call, low proactivity, and arbiter reload', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-01T14:00:00+08:00'))

    let activeCall = true
    let proactivity = 20
    let activeArbiter: AttentionArbiter | undefined = new AttentionArbiter({
      now: () => Date.now(),
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => proactivity,
    })
    const arbiterA = activeArbiter
    cleanups.push(async () => { arbiterA.dispose() })

    const innerNotices: string[] = []
    const inner = new InnerStateNoticeScheduler({
      now: () => Date.now(),
      pollIntervalMs: 60_000,
      attentionGate: () => activeArbiter,
      allRootsIdle: () => true,
      isSilent: () => false,
      proactivity: () => proactivity,
      hasActiveCall: () => activeCall,
      readCompanionState: () => ({ vitals: { hunger: 0.9, thirst: 0.1, sleepiness: 0.1 }, resting: 'awake' }),
      pushNotice: (_sid, text) => { innerNotices.push(text); return true },
      clearNotices: () => {},
    })
    cleanups.push(async () => { inner.dispose() })

    const proactive = new ProactiveEngine({
      now: () => Date.now(),
      rng: () => 0.5,
      pollIntervalMs: 60_000,
      attentionGate: () => activeArbiter,
      readProfile: () => makeProfile({ proactiveChat: { enabled: true, vibePreset: 'chatty-clingy' } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => undefined,
      isSilent: () => false,
      hasActiveCall: () => activeCall,
      readProactivity: () => proactivity,
      pushNotice: () => false,
      clearNotices: () => {},
    })
    cleanups.push(async () => { proactive.dispose() })

    const proactiveTickSpy = vi.spyOn(proactive, 'evaluateTick')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(innerNotices).toHaveLength(0)
    expect(proactiveTickSpy).toHaveBeenCalledTimes(1)

    activeCall = false
    proactivity = 85
    await vi.advanceTimersByTimeAsync(60_000)
    expect(innerNotices.length).toBeGreaterThanOrEqual(1)
    expect(proactiveTickSpy).toHaveBeenCalledTimes(2)

    // Simulate avenloAttentionArbiter reload: old arbiter disposes, schedulers detach & re-attach to new arbiter
    const arbiterB = new AttentionArbiter({
      now: () => Date.now(),
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 85,
    })
    cleanups.push(async () => { arbiterB.dispose() })
    const registerBSpy = vi.spyOn(arbiterB, 'registerWakeupTask')

    inner.detachWakeupSchedule()
    proactive.detachWakeupSchedule()
    arbiterA.dispose()
    activeArbiter = arbiterB
    inner.attachWakeupSchedule()
    proactive.syncCalibrationToAttentionGate()
    expect(registerBSpy).toHaveBeenCalledTimes(2)

    const beforeReloadTicks = proactiveTickSpy.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(proactiveTickSpy.mock.calls.length).toBeGreaterThan(beforeReloadTicks)
  })

  it('recovers PetRefreshController after cooldown and reconciles stale DB updates in createWatchViewStream', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    let persisted = '{"rev":0}'
    const dbPayload = '{"rev":1}'
    let failTransient = true
    let refreshCalls = 0
    const controller = new PetRefreshController({
      isActive: () => true,
      readPayload: () => dbPayload,
      persistedPayload: () => persisted,
      runRefresh: async (_sig, onRead) => {
        refreshCalls += 1
        onRead(dbPayload)
        if (failTransient) throw new Error('EBUSY: transient lock')
        persisted = dbPayload
        controller.clearFailure()
      },
      onFirstFailure: () => {},
    })
    cleanups.push(async () => { controller.abort(new Error('test done')) })

    controller.requestRefresh()
    await Promise.resolve()
    // Exhaust [50, 150, 400]ms fast retries while transient lock persists
    await vi.advanceTimersByTimeAsync(650)
    expect(controller.hasFailure()).toBe(true)
    const callsAfterExhaustion = refreshCalls
    expect(callsAfterExhaustion).toBe(4)

    failTransient = false
    // Within cooldown window, read fails closed without tight retry loops
    expect(() => controller.readCurrentPayload()).toThrow('pet: external synchronization failed')
    expect(refreshCalls).toBe(callsAfterExhaustion)

    // After cooldown elapses, subsequent read initiates recovery and heals automatically
    await vi.advanceTimersByTimeAsync(REFRESH_FAILURE_COOLDOWN_MS + 5)
    expect(() => controller.readCurrentPayload()).toThrow('pet: external synchronization failed')
    await Promise.resolve()
    expect(controller.hasFailure()).toBe(false)
    expect(controller.readCurrentPayload()).toBe(dbPayload)

    vi.useRealTimers()
    const { dbPath, store } = await openReadyStore()
    const raw = readPetStatePayload(openPetCoreDb(dbPath))
    if (raw === undefined) throw new Error('missing pet_state')
    const parsed = JSON.parse(raw) as { format: 2; revision: number; pets: Record<string, ReturnType<typeof initialState>> }
    const legacyState = parsed.pets[LEGACY_PET_ID]
    if (legacyState === undefined) throw new Error('missing legacy pet')
    legacyState.revision += 1
    legacyState.profile.name = '外部同步不崩溃鱼'
    writePetStatePayload(openPetCoreDb(dbPath), parsed.revision, JSON.stringify(parsed))

    const ac = new AbortController()
    const observers = new Set<() => void>()
    const stream = createWatchViewStream(store, observers, () => 0, ac.signal)[Symbol.asyncIterator]()
    const frame = await stream.next()
    ac.abort()
    await stream.return?.()
    expect(frame.done).toBe(false)
    if (!frame.done) expect(frame.value.profile.name).toBe('外部同步不崩溃鱼')
  })

  it('bounds hung dispatchProactiveDelivery and inFlightTierB calls with cleanup timeouts', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })

    let hangFirst = true
    const desktopBubbles: string[] = []
    const mockGate: AmbientAttentionGate = {
      canEmitAmbient: () => true,
      recordAmbientEmitted: () => {},
      dispatchProactiveDelivery: async (request, desktopDeliver) => {
        if (hangFirst) {
          hangFirst = false
          return new Promise(() => {})
        }
        const ok = desktopDeliver ? await desktopDeliver(request) : false
        return { delivered: ok, surface: ok ? 'desktop_pet' : 'suppressed', eventKey: request.eventKey }
      },
    }
    const bridge = createPetProactiveDeliveryBridge({
      resolveArbiter: () => mockGate,
      pushDesktopBubble: (_sid, text) => { desktopBubbles.push(text); return true },
    })
    cleanups.push(async () => { bridge.dispose() })

    const hungPromise = bridge.deliver({
      source: 'proactive-engine',
      category: 'ambient-checkin',
      sessionId: null,
      text: '会超时的投递',
      ttlMs: 10_000,
      eventKey: 'hung-key-1',
      nowMs: Date.now(),
    })
    await vi.advanceTimersByTimeAsync(30_005)
    expect(await hungPromise).toMatchObject({
      delivered: false,
      surface: 'suppressed',
      eventKey: 'hung-key-1',
      viaArbiter: true,
      reason: 'arbiter_dispatch_error',
    })

    // inFlightKeys was cleaned up in finally so retrying the same eventKey succeeds immediately
    const retryResult = await bridge.deliver({
      source: 'proactive-engine',
      category: 'ambient-checkin',
      sessionId: null,
      text: '重试成功气泡',
      ttlMs: 10_000,
      eventKey: 'hung-key-1',
      nowMs: Date.now(),
    })
    expect(retryResult).toMatchObject({ delivered: true, surface: 'desktop_pet', viaArbiter: true })
    expect(desktopBubbles).toEqual(['重试成功气泡'])

    // ProactiveEngine Tier B timeout releases inFlightTierB so subsequent ticks recover
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const adapter = new HangOnceAdapter()
    ctx.llm.registerAdapter(['hang-provider'], adapter)
    const defaultModelKey: string = 'agentDefaultModel'
    ctx.provide(defaultModelKey, { currentSelection: () => ({ provider: 'hang-provider', model: 'hang-model' }) })
    installMockPetAuxiliaryModel(ctx)
    vi.spyOn(ctx.llm, 'resolveModelInfo').mockResolvedValue({
      provider: 'hang-provider',
      id: 'hang-model',
      name: 'hang-model',
      inputModalities: ['text'],
      defaultMaxTokens: 4096,
    })

    const tierBBubbles: string[] = []
    const engine = new ProactiveEngine({
      ctx,
      now: () => Date.now(),
      rng: () => 0.5,
      pollIntervalMs: 0,
      readProfile: () => makeProfile({ proactiveChat: { enabled: true, vibePreset: 'chatty-clingy' } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => undefined,
      isSilent: () => false,
      pushNotice: (_sid, text) => { tierBBubbles.push(text); return true },
      clearNotices: () => {},
    })
    cleanups.push(async () => { engine.dispose() })

    const firstTick = engine.evaluateTick()
    await vi.advanceTimersByTimeAsync(45_005)
    expect(await firstTick).toBe(false)

    await vi.advanceTimersByTimeAsync(15 * 60_000)
    expect(await engine.evaluateTick()).toBe(true)
    expect(tierBBubbles).toEqual(['超时恢复后的早安问候～'])
  })
})
