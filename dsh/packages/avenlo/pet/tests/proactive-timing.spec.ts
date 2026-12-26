import { describe, expect, it, vi } from 'vitest'
import { createMockPetAgent } from './test-llm-mock.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ProactiveEngine, type ProactivePulseView } from '../src/proactive-engine.ts'
import {
  applyNaturalJitter,
  isInHotChatWindow,
  shouldHoldOffForActiveTyping,
} from '../src/proactive-timing.ts'
import type { PetProfile } from '../src/types.ts'

function buddyProfile(): PetProfile {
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
    },
  }
}

describe('proactive timing, micro-pause hold-off, natural jitter, and hot-chat protection', () => {
  it('applies bounded +/-25% natural jitter and hot-chat window checks', () => {
    expect(applyNaturalJitter(10 * 60_000, () => 0)).toBe(7.5 * 60_000)
    expect(applyNaturalJitter(10 * 60_000, () => 0.5)).toBe(10 * 60_000)
    expect(applyNaturalJitter(10 * 60_000, () => 1)).toBe(12.5 * 60_000)
    expect(isInHotChatWindow(100_000, 50_000)).toBe(true)
    expect(isInHotChatWindow(100_000, 10_000)).toBe(false)
  })

  it('defers soft moments during active typing (<3s idle) without burning cooldown and fires in 3s..45s micro-pause', () => {
    const typingPulse: ProactivePulseView = {
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 1_200,
      continuousCategoryMs: 25 * 60_000,
      switchCount5m: 6,
      ideTerminalPingPong5m: 7,
      sampledAt: 1000,
    }
    expect(shouldHoldOffForActiveTyping('ambient-checkin', typingPulse)).toBe(true)
    expect(shouldHoldOffForActiveTyping('schedule-shift', typingPulse)).toBe(true)
    expect(shouldHoldOffForActiveTyping('focus-to-video', typingPulse)).toBe(true)
    expect(shouldHoldOffForActiveTyping('ide-terminal-stuck', typingPulse)).toBe(true)
    expect(shouldHoldOffForActiveTyping('late-night-grind', typingPulse)).toBe(false)
    expect(shouldHoldOffForActiveTyping('afk-welcome', typingPulse)).toBe(false)

    const pausePulse: ProactivePulseView = { ...typingPulse, idleMs: 4_500 }
    expect(shouldHoldOffForActiveTyping('ambient-checkin', pausePulse)).toBe(false)
    expect(shouldHoldOffForActiveTyping('ide-terminal-stuck', pausePulse)).toBe(false)

    const steppedAwayPulse: ProactivePulseView = { ...typingPulse, idleMs: 60_000 }
    expect(shouldHoldOffForActiveTyping('ide-terminal-stuck', steppedAwayPulse)).toBe(true)
  })

  it('holds off daytime ambient-checkin while user is typing, then emits with actionHint once user pauses', async () => {
    let now = new Date('2026-11-26T14:00:00+08:00').getTime()
    let idleMs = 900
    const tryGenerateEphemeral = vi.fn(async () => ({ kind: 'text' as const, text: '歇口气喝口水呀～' }))
    const timingAgent = createMockPetAgent({
      sessionId: SessionId('timing-1'),
      handler: () => tryGenerateEphemeral(),
    })
    const pushNotice = vi.fn<
      (
        sessionId: SessionId | null,
        text: string,
        ttlMs: number,
        options?: { actionHint?: string },
      ) => boolean
    >(() => true)
    const engine = new ProactiveEngine({
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      readProfile: () => buddyProfile(),
      allRootsIdle: () => true,
      resolveRootAgent: () => timingAgent,
      isSilent: () => false,
      readDesktopPulse: () => ({
        enabled: true,
        category: 'coding',
        paused: false,
        idleMs,
        continuousCategoryMs: 15 * 60_000,
        switchCount5m: 1,
        ideTerminalPingPong5m: 0,
        sampledAt: now,
      }),
      pushNotice,
      clearNotices: vi.fn(),
    })

    // First clear daily-first-open
    expect(await engine.evaluateTick()).toBe(true)
    expect(pushNotice).toHaveBeenCalledTimes(1)

    // 11 minutes later while user is actively typing (`idleMs = 900`): ambient-checkin must defer without consuming LLM call
    now += 11 * 60_000
    idleMs = 900
    expect(await engine.evaluateTick()).toBe(false)
    expect(pushNotice).toHaveBeenCalledTimes(1)

    // Next minute user takes a 4s micro-pause -> deferred check-in fires immediately with actionHint
    now += 60_000
    idleMs = 4_000
    expect(await engine.evaluateTick()).toBe(true)
    expect(pushNotice).toHaveBeenCalledTimes(2)
    expect(pushNotice.mock.calls[1]?.[3]?.actionHint).toBe('greet')
    engine.dispose()
  })
})
