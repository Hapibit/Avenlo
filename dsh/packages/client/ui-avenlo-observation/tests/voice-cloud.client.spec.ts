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
