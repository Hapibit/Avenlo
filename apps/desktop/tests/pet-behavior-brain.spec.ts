// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { PetAvatarDriver, PetRigPoseFrame } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { computeAsymmetricBreath, createPetBehaviorBrain } from '../src/client/pet-behavior-brain.ts'
import { createPetLivingRig, MAX_RIG_ROTATE_X_DEG, MAX_RIG_ROTATE_Y_DEG } from '../src/client/pet-living-rig.ts'

describe('pet-behavior-brain 4-layer Live2D-ready procedural behavioral engine', () => {
  it('routes 8 macro postures with deterministic damping and preserves zeroed pose when paused', () => {
    const brain = createPetBehaviorBrain({ breathingHz: 0.25, seed: 42 })
    brain.setContext({ workState: 'thinking' })
    const thinking = brain.step({
      dtMs: 120,
      nowMs: 120,
      paused: false,
      voicePulse: 0,
      headYawDeg: 1.5,
      headPitchDeg: -0.5,
      translateXPx: 1,
      translateYPx: -1,
      scaleX: 1,
      scaleY: 1,
    })
    expect(thinking.posture).toBe('thinking')
    expect(thinking.headAngleZ).toBeLessThan(0)
    expect(thinking.headAngleX).toBeCloseTo(7.5, 3)

    brain.setContext({ listening: true })
    const listening = brain.step({
      dtMs: 180,
      nowMs: 300,
      paused: false,
      voicePulse: 0,
      headYawDeg: 0,
      headPitchDeg: 0,
      translateXPx: 0,
      translateYPx: 0,
      scaleX: 1,
      scaleY: 1,
    })
    expect(listening.posture).toBe('listening')

    brain.setContext({ speaking: true })
    const speaking = brain.step({
      dtMs: 32,
      nowMs: 332,
      paused: false,
      voicePulse: 0.72,
      headYawDeg: 0,
      headPitchDeg: 0,
      translateXPx: 0,
      translateYPx: 0,
      scaleX: 0.99,
      scaleY: 1.03,
    })
    expect(speaking.posture).toBe('speaking')
    expect(speaking.mouthOpenY).toBeCloseTo(0.72, 3)

    brain.setContext({ sleeping: true, resting: 'sleep', speaking: false, listening: false })
    const resting = brain.step({
      dtMs: 32,
      nowMs: 364,
      paused: true,
      voicePulse: 0.4,
      headYawDeg: 2,
      headPitchDeg: 2,
      translateXPx: 3,
      translateYPx: 3,
      scaleX: 1.02,
      scaleY: 1.02,
    })
    expect(resting.posture).toBe('resting')
    expect(resting.eyeOpenL).toBe(0)
    expect(resting.mouthOpenY).toBe(0)
    expect(resting.breath).toBe(0)
    expect(resting.bodyAngleX).toBe(0)
  })

  it('produces asymmetrical breathing peaking near 38% inhale phase and decays to prolonged exhale', () => {
    expect(computeAsymmetricBreath(0)).toBeCloseTo(0, 5)
    expect(computeAsymmetricBreath(0.38)).toBeCloseTo(1, 5)
    expect(computeAsymmetricBreath(0.7)).toBeLessThan(computeAsymmetricBreath(0.38))
    expect(computeAsymmetricBreath(1)).toBeCloseTo(0, 5)
  })

  it('exhibits eye-before-head lead, blink-on-saccade coupling, and thinking upward-right gaze aversion', () => {
    vi.useFakeTimers()
    try {
      let now = 1000
      const el = document.createElement('div')
      document.body.append(el)
      const rig = createPetLivingRig(el, { now: () => now, gazeTauMs: 105, breathingHz: 0.25 })
      const frames: PetRigPoseFrame[] = []
      const driver: PetAvatarDriver = {
        applyPose: vi.fn((frame: PetRigPoseFrame) => { frames.push(frame) }),
        dispose: vi.fn(),
      }
      rig.attachDriver?.(driver)
      rig.setState({ sleeping: false, sulking: false, dragging: false, hidden: false, panicHidden: false })

      // Large rapid cursor jump triggers saccade-coupled blink and faster eye convergence than head
      rig.setCursorTarget(0.95, 0)
      now += 24
      vi.advanceTimersToNextFrame()
      const earlyFrame = rig.poseFrame?.()
      expect(earlyFrame).toBeDefined()
      expect(earlyFrame!.eyeBallX).toBeGreaterThan(Math.abs(earlyFrame!.headAngleX) / 30)
      expect(earlyFrame!.eyeOpenL).toBeLessThan(1)

      // Strict 2.5D shell clamps still hold
      const snap = rig.snapshot()
      expect(Math.abs(snap.rotateYDeg)).toBeLessThanOrEqual(MAX_RIG_ROTATE_Y_DEG)
      expect(Math.abs(snap.rotateXDeg)).toBeLessThanOrEqual(MAX_RIG_ROTATE_X_DEG)
      expect(el.dataset.rigPosture).toBe('idle')

      // Thinking mode shifts gaze subtly upward-right when cursor returns to center
      rig.setBehaviorContext?.({ workState: 'thinking', chatAffect: 'happy', mood: { energy: 0.8, warmth: 0.85, calm: 0.7 } })
      rig.setCursorTarget(0, 0)
      for (let i = 0; i < 24; i += 1) {
        now += 32
        vi.advanceTimersToNextFrame()
      }
      const thinkingFrame = rig.poseFrame?.()
      expect(thinkingFrame?.posture).toBe('thinking')
      expect(thinkingFrame!.eyeBallX).toBeGreaterThan(0.1)
      expect(thinkingFrame!.eyeBallY).toBeGreaterThan(0.1)
      expect(thinkingFrame!.valence).toBeGreaterThan(0.4)
      expect(driver.applyPose).toHaveBeenCalled()

      rig.dispose()
      expect(driver.dispose).toHaveBeenCalledTimes(1)
      expect(el.dataset.rigPosture).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('routes high normalized [0,1] anger >= 0.55 to sulking with negative valence and elevated arousal', () => {
    const brain = createPetBehaviorBrain({ breathingHz: 0.25, seed: 7 })
    brain.setContext({ anger: 0.3, mood: { energy: 0.5, warmth: 0.5, calm: 0.5 } })
    const mild = brain.step({
      dtMs: 120,
      nowMs: 120,
      paused: false,
      voicePulse: 0,
      headYawDeg: 0,
      headPitchDeg: 0,
      translateXPx: 0,
      translateYPx: 0,
      scaleX: 1,
      scaleY: 1,
    })
    expect(mild.posture).toBe('idle')

    brain.setContext({ anger: 0.6, mood: { energy: 0.5, warmth: 0.2, calm: 0.3 } })
    let sulk = mild
    for (let i = 0; i < 12; i += 1) {
      sulk = brain.step({
        dtMs: 100,
        nowMs: 220 + i * 100,
        paused: false,
        voicePulse: 0,
        headYawDeg: 0,
        headPitchDeg: 0,
        translateXPx: 0,
        translateYPx: 0,
        scaleX: 1,
        scaleY: 1,
      })
    }
    expect(sulk.posture).toBe('sulking')
    expect(sulk.valence).toBeLessThan(-0.3)
    expect(sulk.arousal).toBeGreaterThan(0.7)
    expect(sulk.headAngleZ).toBeLessThan(0)
  })
})
