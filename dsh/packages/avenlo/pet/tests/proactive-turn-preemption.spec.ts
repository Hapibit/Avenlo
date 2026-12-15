import { describe, expect, it, vi } from 'vitest'
import { ProactiveEngine } from '../src/proactive-engine.ts'
import type { PetProfile } from '../src/types.ts'

function baseProfile(): PetProfile {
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
      dailyMaxTokens: 2000,
    },
  }
}

describe('pet proactive engine turn preemption and token accounting', () => {
  it('aborts in-flight Tier B immediately on onTurnStart() and still accounts spent prompt tokens', async () => {
    const nowMs = new Date(2026, 10, 21, 10, 0, 0).getTime()
    let sawAbort = false
    const fakeAgent = {
      status: 'idle',
      session: { id: 'sess-pet-b3' },
      inbox: { nextTurn: [], nextStep: [] },
      options: { provider: 'mock', model: 'mock' },
      tryGenerateEphemeral: vi.fn(async (opts: { signal: AbortSignal }) => {
        await new Promise<void>((resolve) => {
          opts.signal.addEventListener('abort', () => {
            sawAbort = true
            resolve()
          }, { once: true })
          const t = setTimeout(resolve, 1500)
          t.unref()
        })
        return { kind: 'unavailable' as const }
      }),
    }

    const engine = new ProactiveEngine({
      now: () => nowMs,
      pollIntervalMs: 0,
      readProfile: baseProfile,
      allRootsIdle: () => true,
      resolveRootAgent: () => fakeAgent as never,
      isSilent: () => false,
      isPanicSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 50,
      readDesktopPulse: () => undefined,
      readCompanionSnapshot: () => undefined,
      readMemoryDigest: () => undefined,
      readAmbientNow: () => undefined,
      pushNotice: () => true,
      clearNotices: () => {},
    })

    const tick = engine.evaluateTick()
    await new Promise(resolve => setTimeout(resolve, 25))
    engine.onTurnStart()
    const emitted = await tick

    expect(emitted).toBe(false)
    expect(sawAbort).toBe(true)
    expect(engine.getDailyUsage().dailyTokensUsed).toBeGreaterThan(0)
    engine.dispose()
  })
})
