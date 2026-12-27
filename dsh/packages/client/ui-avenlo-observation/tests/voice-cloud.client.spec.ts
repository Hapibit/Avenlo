// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createCloudField, mountVoiceCloud } from '../src/client/voice-cloud.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('createCloudField renders deterministic interior alpha and clears previously opaque exterior pixels', () => {
  const size = 24
  const pixels = new Uint8ClampedArray(size * size * 4)
  pixels[3] = 255 // Top-left corner outside scalloped outline
  const draw = createCloudField(size)
  draw(pixels, 0, 0)
  expect(pixels[3]).toBe(0)
  const centerIndex = (Math.floor(size / 2) * size + Math.floor(size / 2)) * 4
  expect(pixels[centerIndex + 3]).toBeGreaterThan(200)
})

it('mountVoiceCloud schedules frames with setTimeout + rAF instead of spinning at 60Hz and clears both on dispose', () => {
  vi.useFakeTimers()
  const rafCallbacks: FrameRequestCallback[] = []
  let nextRafId = 1
  const cancelRaf = vi.fn()
  vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
    rafCallbacks.push(cb)
    return nextRafId++
  }))
  vi.stubGlobal('cancelAnimationFrame', cancelRaf)
  vi.stubGlobal('CanvasRenderingContext2D', vi.fn())
  vi.stubGlobal('matchMedia', vi.fn(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })))

  const putImageData = vi.fn()
  const canvas = document.createElement('canvas')
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
    width: 48, height: 48, top: 0, left: 0, right: 48, bottom: 48, x: 0, y: 0, toJSON: () => ({}),
  })
  vi.spyOn(canvas, 'getContext').mockReturnValue({
    createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    putImageData,
  } as never)

  const handle = mountVoiceCloud(canvas)
  expect(handle).toBeDefined()
  expect(putImageData).toHaveBeenCalledTimes(1)

  handle!.update('listening', 0.3)
  expect(rafCallbacks).toHaveLength(1)
  const firstFrame = rafCallbacks.shift()!
  firstFrame(performance.now())
  expect(putImageData).toHaveBeenCalledTimes(2)
  // After painting a 30fps frame, next wake-up is gated by setTimeout instead of queueing another immediate rAF.
  expect(rafCallbacks).toHaveLength(0)

  vi.advanceTimersByTime(40)
  expect(rafCallbacks).toHaveLength(1)
  handle!.dispose()
  expect(cancelRaf).toHaveBeenCalled()
})

it('mountVoiceCloud ignores update() calls after dispose() so requestAnimationFrame can never restart', () => {
  vi.useFakeTimers()
  const requestRaf = vi.fn((_cb: FrameRequestCallback) => 1)
  const cancelRaf = vi.fn()
  vi.stubGlobal('requestAnimationFrame', requestRaf)
  vi.stubGlobal('cancelAnimationFrame', cancelRaf)
  vi.stubGlobal('CanvasRenderingContext2D', vi.fn())
  vi.stubGlobal('matchMedia', vi.fn(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })))

  const putImageData = vi.fn()
  const canvas = document.createElement('canvas')
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
    width: 48, height: 48, top: 0, left: 0, right: 48, bottom: 48, x: 0, y: 0, toJSON: () => ({}),
  })
  vi.spyOn(canvas, 'getContext').mockReturnValue({
    createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    putImageData,
  } as never)

  const handle = mountVoiceCloud(canvas)
  expect(handle).toBeDefined()
  expect(putImageData).toHaveBeenCalledTimes(1)
  expect(requestRaf).not.toHaveBeenCalled()

  handle!.dispose()
  handle!.update('listening', 0.6)
  handle!.update('muted', 0)
  handle!.update('speaking', 0.8)
  vi.advanceTimersByTime(100)

  expect(requestRaf).not.toHaveBeenCalled()
  expect(putImageData).toHaveBeenCalledTimes(1)
})

function smoothstep01(t: number): number {
  if (t <= 0) return 0
  if (t >= 1) return 1
  return t * t * (3 - 2 * t)
}

function renderReferenceCloudField(size: number, time: number, energy: number): Uint8ClampedArray {
  const { sin, cos } = Math
  const coords = new Float32Array(size)
  const edge = new Float32Array(size * size)
  const flowX = new Float32Array(size)
  const flowY = new Float32Array(size)
  const step = 2 / size
  for (let i = 0; i < size; i++) coords[i] = (i + .5) * step - 1
  for (let row = 0, i = 0; row < size; row++) {
    const y = coords[row] ?? 0
    for (let col = 0; col < size; col++, i++) {
      const x = coords[col] ?? 0
      const petal = Math.cos(8 * Math.atan2(y, x))
      edge[i] = .789 + .033 * petal - .012 * petal * petal - Math.hypot(x, y)
    }
  }
  const feather = .017 + 1.6 / size
  const halfNegFeather = -.5 * feather
  const invFeather = 1 / feather
  const invDepth1 = 1 / .255
  const invDepth2 = 1 / .097
  const invPearl = 1 / .085
  const swell = .008 * sin(2 * time) + .038 * energy
  const shiftX = .19 * cos(time)
  const shiftY = .17 * sin(time)
  const driftScale = .088 + .05 * energy
  const skyEnergy = 39 + 12 * energy
  const twoTime = 2 * time
  for (let i = 0; i < size; i++) {
    const p = coords[i] ?? 0
    flowX[i] = .108 * sin(4.2 * p - twoTime) + .046 * cos(7 * p + time)
    flowY[i] = .14 * cos(3.7 * p + twoTime) + .039 * sin(6 * p - time)
  }
  const pixels = new Uint8ClampedArray(size * size * 4)
  for (let i = 0, row = 0; row < size; row++) {
    const y = coords[row] ?? 0
    const fx = flowX[row] ?? 0
    const depthY = .058 * y
    const pearlY = .62 - .22 * y
    const blueY = .49 * y
    for (let col = 0; col < size; col++, i++) {
      const k = 4 * i
      const fy = flowY[col] ?? 0
      const drift = fx + fy
      const distance = (edge[i] ?? 0) + swell + driftScale * drift
      if (distance < halfNegFeather) continue
      const a = (coords[col] ?? 0) + fx
      const b = y + fy
      const depth = distance + .222 * drift + depthY
      const wash = .65 * smoothstep01((depth + .012) * invDepth1)
        + .35 * smoothstep01((depth - .058) * invDepth2)
      const px = a + shiftX + .06
      const py = b - .275 - shiftY
      const pool = smoothstep01(1 - 1.18 * px * px - 1.72 * py * py)
      const sx = a - shiftX
      const sy = b + .34 + shiftY
      const sky = smoothstep01(1 - 1.57 * sx * sx - 2.46 * sy * sy)
      const blue = smoothstep01(.5 + .33 * sin(4.7 * a - 3 * b - time) + blueY)
      const pearl = (1 - smoothstep01(distance * invPearl)) * pearlY
      const alpha = smoothstep01(.5 + distance * invFeather)
      pixels[k] = 103 + 68 * pearl - 101 * wash + 14 * sky + 9 * blue
      pixels[k + 1] = 218 + 22 * pearl - 34 * wash - 36 * pool + skyEnergy * sky - 33 * blue
      pixels[k + 2] = 252 - 8 * pool - 12 * sky
      pixels[k + 3] = 255 * alpha * (.83 + .17 * wash)
    }
  }
  return pixels
}

it('createCloudField(96) separable trig LUT matches reference Math.sin(4.7*a - 3*b - time) within <= 1 byte per channel', () => {
  const size = 96
  const draw = createCloudField(size)
  const actual = new Uint8ClampedArray(size * size * 4)
  for (const [time, energy] of [[0, 0], [1.234, 0.42], [4.91, 0.95]] as const) {
    actual.fill(0)
    draw(actual, time, energy)
    const expected = renderReferenceCloudField(size, time, energy)
    let maxDiff = 0
    for (let i = 0; i < actual.length; i++) {
      const diff = Math.abs((actual[i] ?? 0) - (expected[i] ?? 0))
      if (diff > maxDiff) maxDiff = diff
    }
    expect(maxDiff).toBeLessThanOrEqual(1)
  }
})
