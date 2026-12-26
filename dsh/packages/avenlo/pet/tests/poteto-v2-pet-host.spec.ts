import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { AttentionGate } from '../../companion/src/attention-arbiter.ts'
import { wrapAttentionGateService } from '../src/ambient-replan-dispatcher.ts'
import type { PetBubbleAction } from '../src/desktop.ts'
import * as petPlugin from '../src/index.ts'
import type { AmbientAttentionGate } from '../src/inner-state-notices.ts'
import { ProactiveEngine, type ProactivePulseView } from '../src/proactive-engine.ts'
import type { PetProfile } from '../src/types.ts'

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

import { createMockPetAgent } from './test-llm-mock.ts'

type PushNoticeMockFn = (
  sessionId: SessionId | null,
  text: string,
  ttlMs: number,
  options?: { noticeId?: string; actions?: readonly PetBubbleAction[]; priority?: 'normal' | 'interactive' },
) => boolean

describe('poteto-v2 host proactive-engine regressions', () => {
  it('P2: falls back to Tier A late-night-grind when async late-night-anger Tier B skips in 01:00-04:59 window', async () => {
    const now = new Date('2026-12-05T02:30:00+08:00').getTime()
    const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
    const tryGenerateEphemeral = vi.fn(async () => ({ kind: 'text' as const, text: '[SKIP]' }))
    const rootAgent = createMockPetAgent({
      sessionId: SessionId('root-late-night'),
      handler: () => tryGenerateEphemeral(),
    })
    const pulse: ProactivePulseView = {
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 1_500,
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
      allRootsIdle: () => true,
      resolveRootAgent: () => rootAgent,
      isSilent: () => false,
      readDesktopPulse: () => pulse,
      pushNotice,
      clearNotices: vi.fn(),
    })

    try {
      engine.onDesktopPulse(pulse)
      await vi.waitFor(() => {
        expect(tryGenerateEphemeral).toHaveBeenCalledTimes(1)
        expect(pushNotice).toHaveBeenCalledTimes(1)
      })
      expect(pushNotice.mock.calls[0]?.[3]?.noticeId).toMatch(/^proactive-late-night-grind-/)
      expect(pushNotice.mock.calls[0]?.[1]).toContain('连轴肝')
    } finally {
      engine.dispose()
    }
  })

  it('P2: falls back to deferred Tier A late-night-grind when async late-night-anger Tier B aborts due to root becoming busy', async () => {
    const now = new Date('2026-12-05T03:10:00+08:00').getTime()
    let rootIdle = true
    let resolveGen!: (v: { kind: 'text'; text: string }) => void
    const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
    const tryGenerateEphemeral = vi.fn(() => new Promise<{ kind: 'text'; text: string }>((r) => { resolveGen = r }))
    const lateAbortAgent = createMockPetAgent({
      sessionId: SessionId('root-late-abort'),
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
    const realGate = new AttentionGate({
      now: () => now,
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 85,
    })
    const wrappedGate = wrapAttentionGateService(realGate)!
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.4,
      pollIntervalMs: 0,
      attentionGate: () => wrappedGate,
      readProactivity: () => 85,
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

      // Root becomes busy mid-flight -> Tier B aborts, should enqueue deferred late-night-grind
      rootIdle = false
      resolveGen({ kind: 'text', text: '快睡啦！' })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(pushNotice).not.toHaveBeenCalled()

      // Once root returns idle, replanning emits the deferred late-night-grind fallback!
      rootIdle = true
      expect(engine.replanAmbientNow({ atWorkflowBoundary: true, pulse })).toBe(1)
      expect(pushNotice).toHaveBeenCalledTimes(1)
      expect(pushNotice.mock.calls[0]?.[3]?.noticeId).toMatch(/^proactive-late-night-grind-/)
    } finally {
      engine.dispose()
    }
  })

  it('P2: records markAttemptAt and increments tierBTurnsToday when post-generation canEmitKind rejects a Tier B candidate', async () => {
    const now = new Date('2026-12-06T10:30:00+08:00').getTime()
    let gateAllowed = true
    const gate: AmbientAttentionGate = {
      canEmitAmbient: () => gateAllowed,
      recordAmbientEmitted: vi.fn(),
    }
    const tryGenerateEphemeral = vi.fn(async () => {
      // Simulate post-generation gate flip (after tokens have already been spent)
      gateAllowed = false
      return { kind: 'text' as const, text: '要不要喝口水休息一下？' }
    })
    const spinGuardAgent = createMockPetAgent({
      sessionId: SessionId('root-spin-guard'),
      handler: () => tryGenerateEphemeral(),
    })
    const pushNotice = vi.fn<PushNoticeMockFn>(() => true)
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.4,
      pollIntervalMs: 0,
      attentionGate: () => gate,
      readProfile: () => baseProfile({
        proactiveChat: { enabled: true, vibePreset: 'chatty-clingy', dailyMaxTurns: 1, dailyMaxTokens: 20_000 },
      }),
      allRootsIdle: () => true,
      resolveRootAgent: () => spinGuardAgent,
      isSilent: () => false,
      pushNotice,
      clearNotices: vi.fn(),
    })

    try {
      // First tick triggers daily-first-open Tier B, spends tokens, then post-generation canEmitKind rejects it
      expect(await engine.evaluateTick()).toBe(false)
      expect(tryGenerateEphemeral).toHaveBeenCalledTimes(1)
      expect(pushNotice).not.toHaveBeenCalled()

      // Even if the gate opens again immediately on the next tick, tierBTurnsToday (dailyMaxTurns: 1) AND markAttemptAt
      // MUST block another Tier B LLM call so it cannot spin-loop token spend!
      gateAllowed = true
      expect(await engine.evaluateTick()).toBe(false)
      expect(tryGenerateEphemeral).toHaveBeenCalledTimes(1)
    } finally {
      engine.dispose()
    }
  })

  it('P0: clears work state instead of emitting terminal success on turn/end while session has an active voice or Skydive call', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'avenlo-pet-voice-work-'))
    const previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = homeDir
    const ctx = new Context()
    class InstantAdapter extends LlmAdapter {
      override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '好的，已完成操作' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    try {
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
      await ctx.plugin(PluginState)
      ctx.llm.registerAdapter(['mock'], new InstantAdapter())
      const loop = await mountAgentLoopTestHarness(ctx)
      const callSid = SessionId('voice-call-session')
      const textSid = SessionId('plain-text-session')
      const callAgent = await loop.create(callSid, { provider: 'mock', model: 'mock' })
      const textAgent = await loop.create(textSid, { provider: 'mock', model: 'mock' })

      const activeCallIds = new Set<string>([String(callSid)])
      ctx.provide('avenloVoicePresence', {
        hasActiveCall: (sessionId?: string) => (sessionId === undefined ? activeCallIds.size > 0 : activeCallIds.has(sessionId)),
      })

      await ctx.plugin(petPlugin)

      const sig = new AbortController().signal
      const principal: Principal = { kind: 'owner' }
      const invocation: RemoteInvocation = {
        request: { namespace: 'avenloPet', method: 'watch', args: {} },
        service: 'avenloPetUi',
        peer: { id: brandString<PeerId>('pet-voice-peer'), ctx, principal, interactions: 'none', signal: sig, dispose: async () => {} },
        signal: sig,
        uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
      }
      const owner = ctx.extend({ invocation }).avenloPetUi

      const readLatestView = async () => {
        const ac = new AbortController()
        for await (const view of owner.watch(ac.signal)) {
          ac.abort()
          return view
        }
        throw new Error('no pet view emitted')
      }

      // 1. Voice-call / Skydive session finishes a step -> work state MUST NOT stick at 'success' (which triggers "任务已完成" audio!)
      callAgent.followup(createUserMessage({ source: { kind: 'user', rpcId: 'u-call-1' }, content: [{ type: 'text', text: '帮我点一下设置' }] }))
      await callAgent.whenIdle()
      const afterCallTurn = await readLatestView()
      expect(afterCallTurn.work.state).toBe('idle')

      // 2. Non-call text session finishes a task -> still reports 'success' normally
      textAgent.followup(createUserMessage({ source: { kind: 'user', rpcId: 'u-text-1' }, content: [{ type: 'text', text: '总结文档' }] }))
      await textAgent.whenIdle()
      const afterTextTurn = await readLatestView()
      expect(afterTextTurn.work.state).toBe('success')
    } finally {
      await ctx.fiber.dispose()
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      if (resolve(homeDir).startsWith(resolve(tmpdir()) + sep + 'avenlo-pet-voice-work-')) {
        await rm(homeDir, { recursive: true, force: true })
      }
    }
  })
})
