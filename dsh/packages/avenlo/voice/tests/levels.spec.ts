import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLevelMonitor, meterHeights, quantizeLevel, rmsFromPcm16, shouldGateEcho, smoothLevel } from '../src/client/levels.ts'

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

describe('meter heights', () => {
  it('stays flat when the mic is silent so idle cannot look like capture', () => {
    expect(meterHeights(0)).toEqual([0, 0, 0, 0, 0, 0, 0])
    expect(meterHeights(0.005)).toEqual([0, 0, 0, 0, 0, 0, 0])
  })

  it('raises bars for quiet-but-real speech energy', () => {
    expect(meterHeights(0.02).some(height => height > 0)).toBe(true)
  })

  it('raises the center bars when there is real energy', () => {
    const bars = meterHeights(0.5)
    expect(bars[3]).toBeGreaterThan(bars[0] ?? 0)
    expect(bars.every(height => height > 0)).toBe(true)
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

describe('quantizeLevel and createLevelMonitor dedup', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('clamps and rounds levels to two decimal places', () => {
    expect(quantizeLevel(-0.2)).toBe(0)
    expect(quantizeLevel(0.1234)).toBe(0.12)
    expect(quantizeLevel(0.126)).toBe(0.13)
    expect(quantizeLevel(1.5)).toBe(1)
  })

  it('skips duplicate consecutive quantized RMS emissions', () => {
    let rafCallback: ((now: number) => void) | undefined
    let sampleByte = 128
    class FakeAudioContext {
      state: AudioContextState = 'running'
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() })
      createAnalyser = () => ({
        fftSize: 256,
        smoothingTimeConstant: 0.7,
        getByteTimeDomainData: (buf: Uint8Array) => { buf.fill(sampleByte) },
      })
      resume = vi.fn(async () => undefined)
      close = vi.fn(async () => undefined)
    }
    vi.stubGlobal('AudioContext', FakeAudioContext)
    vi.stubGlobal('window', {
      requestAnimationFrame: (cb: (now: number) => void) => { rafCallback = cb; return 1 },
      cancelAnimationFrame: vi.fn(),
    })

    const emitted: number[] = []
    const stop = createLevelMonitor({} as MediaStream, (level) => { emitted.push(level) })
    rafCallback?.(100)
    rafCallback?.(200) // still 0 -> deduplicated
    sampleByte = 192
    rafCallback?.(300) // rises above 0
    stop()

    expect(emitted.length).toBe(2)
    expect(emitted[0]).toBe(0)
    expect(emitted[1]).toBeGreaterThan(0)
    expect(Number(emitted[1]!.toFixed(2))).toBe(emitted[1])
  })
})
