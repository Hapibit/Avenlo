import { describe, expect, it } from 'vitest'
import { HANDOFF_HYST, HANDOFF_PX, LEVEL_FONT, pickLevel } from '../src/client/ladder.ts'

describe('summary ladder', () => {
  it('keeps the ThoughtDAG ladder constants', () => {
    expect(LEVEL_FONT).toEqual([72, 48, 30, 22])
    expect(HANDOFF_PX).toBe(15)
  })

  it('returns the deepest level for a non-positive zoom', () => {
    expect(pickLevel(0, 0)).toBe(3)
    expect(pickLevel(-1, 2)).toBe(3)
  })

  it('picks the deepest legible level when everything is legible', () => {
    expect(pickLevel(1, 0)).toBe(3)
    expect(pickLevel(2, 3)).toBe(3)
  })

  it('falls back to the shallowest level when nothing reaches the handoff', () => {
    expect(pickLevel(0.01, 0)).toBe(0)
  })

  it('hands a level over when its text is exactly HANDOFF_PX on screen', () => {
    const boundary = HANDOFF_PX / LEVEL_FONT[2] // 30 canvas px × 0.5 = 15 screen px
    expect(pickLevel(boundary, 3)).toBe(2)
    expect(pickLevel(boundary - 0.001, 3)).toBe(1)
  })

  it('applies 1.2px hysteresis in both directions', () => {
    const climb = (HANDOFF_PX + HANDOFF_HYST) / LEVEL_FONT[3]
    const hold = (HANDOFF_PX - HANDOFF_HYST) / LEVEL_FONT[3]
    // A deeper level needs 16.2px on screen, not 15px, before it takes over…
    expect(pickLevel(climb - 1e-6, 2)).toBe(2)
    expect(pickLevel(climb + 1e-6, 2)).toBe(3)
    // …and the current level holds until its text drops below 13.8px.
    expect(pickLevel(hold + 1e-4, 3)).toBe(3)
    expect(pickLevel(hold - 1e-4, 3)).toBe(2)
    // Same zoom, different history: 15.4px keeps level 3 once there, but cannot reach it from below.
    expect(pickLevel(0.7, 3)).toBe(3)
    expect(pickLevel(0.7, 0)).toBe(2)
  })

  it('never steps down while zooming in', () => {
    let previous = 0
    for (let zoom = 0.1; zoom <= 2; zoom += 0.01) {
      const level = pickLevel(zoom, previous)
      expect(level).toBeGreaterThanOrEqual(previous)
      previous = level
    }
  })

  it('never steps up while zooming out', () => {
    let previous = 3
    for (let zoom = 2; zoom >= 0.11; zoom -= 0.01) {
      const level = pickLevel(zoom, previous)
      expect(level).toBeLessThanOrEqual(previous)
      previous = level
    }
  })

  it('is a fixed point, so a re-render cannot move the level', () => {
    for (const zoom of [0.3, 0.5, 0.62, 0.7, 0.75, 0.9, 1.4]) {
      const level = pickLevel(zoom, 0)
      expect(pickLevel(zoom, level)).toBe(level)
    }
  })
})
