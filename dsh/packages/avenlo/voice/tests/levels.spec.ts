import { describe, expect, it } from 'vitest'
import { quantizeLevel, rmsFromPcm16, shouldGateEcho, smoothLevel } from '../src/client/levels.ts'

describe('echo gate', () => {
  it('drops quiet mic samples while the speaker is active', () => {
    expect(shouldGateEcho(0.02, 0.2)).toBe(true)
  })

  it('lets barge-in through', () => {
    expect(shouldGateEcho(0.3, 0.2)).toBe(false)
  })

  it('passes mic audio when the speaker is idle', () => {
    expect(shouldGateEcho(0.02, 0)).toBe(false)
  })
})

describe('level smoothing', () => {
  it('attacks faster than it releases', () => {
    const up = smoothLevel(0.1, 0.9)
    const down = smoothLevel(0.9, 0.1)
    expect(up - 0.1).toBeGreaterThan(0.9 - down)
    expect(up).toBeLessThan(0.9)
    expect(down).toBeGreaterThan(0.1)
  })
})

describe('rmsFromPcm16', () => {
  it('returns zero for empty or silent PCM16 frames and positive RMS for speech energy', () => {
    expect(rmsFromPcm16(new Int16Array(0))).toBe(0)
    expect(rmsFromPcm16(new Int16Array(64))).toBe(0)
    const active = new Int16Array(64).fill(8192)
    expect(rmsFromPcm16(active)).toBeGreaterThan(0.2)
  })
})

describe('quantizeLevel', () => {
  it('clamps and rounds levels to two decimal places', () => {
    expect(quantizeLevel(-0.2)).toBe(0)
    expect(quantizeLevel(0.1234)).toBe(0.12)
    expect(quantizeLevel(0.126)).toBe(0.13)
    expect(quantizeLevel(1.5)).toBe(1)
  })
})
