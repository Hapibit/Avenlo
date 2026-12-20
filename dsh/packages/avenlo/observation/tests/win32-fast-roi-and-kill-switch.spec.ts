import { afterEach, describe, expect, it } from 'vitest'
import {
  bgraToGrayscaleLuma,
  captureRoiGrayscale,
  clampRoiBounds,
  compareRoiGrayscale,
  computeLumaMadScore,
  computeRoiPixelMad,
  CornerSlamDetector,
  createLocalObservationBackend,
  CuaWorkerClient,
  DoubleEscDetector,
  executeFastMouseBatch,
  HumanTakeoverDetector,
  KillSwitchCoordinator,
  loadWin32RoiCaptureFfi,
  POST_ACTION_MAD_CHANGE_THRESHOLD,
  type FastMousePoint,
  type VirtualScreenBounds,
  type Win32MouseFfi,
  type Win32RoiCaptureFfi,
} from '../src/index.ts'
import { createCuaWorkerDispatcher } from '../src/cua-worker-entry.ts'
import { decodeWin32MouseInput, MOUSEEVENTF_ABSOLUTE } from '../src/win32-fast-mouse.ts'

function createSyntheticScreenRoiFfi(
  screenWidth: number,
  screenHeight: number,
  virtualBounds: VirtualScreenBounds,
  fillLuma = 220,
): {
  readonly ffi: Win32RoiCaptureFfi
  readonly screenLuma: Uint8Array
  paintRect: (left: number, top: number, width: number, height: number, lumaVal: number) => void
  downsample64x36: () => Uint8Array
} {
  const screenLuma = new Uint8Array(screenWidth * screenHeight).fill(fillLuma)

  const paintRect = (left: number, top: number, width: number, height: number, lumaVal: number): void => {
    for (let y = top; y < top + height; y += 1) {
      if (y < virtualBounds.top || y >= virtualBounds.top + virtualBounds.height) continue
      const rowOffset = (y - virtualBounds.top) * screenWidth
      for (let x = left; x < left + width; x += 1) {
        if (x < virtualBounds.left || x >= virtualBounds.left + virtualBounds.width) continue
        screenLuma[rowOffset + (x - virtualBounds.left)] = lumaVal
      }
    }
  }

  const ffi: Win32RoiCaptureFfi = {
    getVirtualScreenBounds: () => virtualBounds,
    captureRegionBgra: (bounds) => {
      const bgra = new Uint8Array(bounds.width * bounds.height * 4)
      for (let row = 0; row < bounds.height; row += 1) {
        const srcRow = (bounds.top - virtualBounds.top + row) * screenWidth
        for (let col = 0; col < bounds.width; col += 1) {
          const val = screenLuma[srcRow + (bounds.left - virtualBounds.left + col)] ?? 0
          const dst = (row * bounds.width + col) * 4
          bgra[dst] = val
          bgra[dst + 1] = val
          bgra[dst + 2] = val
          bgra[dst + 3] = 255
        }
      }
      return bgra
    },
  }

  // Simulate StretchBlt 64x36 full-screen box-average downscaling.
  const downsample64x36 = (): Uint8Array => {
    const out = new Uint8Array(64 * 36)
    const cellW = screenWidth / 64
    const cellH = screenHeight / 36
    for (let ty = 0; ty < 36; ty += 1) {
      const y0 = Math.floor(ty * cellH)
      const y1 = Math.max(y0 + 1, Math.floor((ty + 1) * cellH))
      for (let tx = 0; tx < 64; tx += 1) {
        const x0 = Math.floor(tx * cellW)
        const x1 = Math.max(x0 + 1, Math.floor((tx + 1) * cellW))
        let sum = 0
        let count = 0
        for (let sy = y0; sy < y1; sy += 1) {
          const rowBase = sy * screenWidth
          for (let sx = x0; sx < x1; sx += 1) {
            sum += screenLuma[rowBase + sx] ?? 0
            count += 1
          }
        }
        out[ty * 64 + tx] = Math.round(sum / Math.max(1, count))
      }
    }
    return out
  }

  return { ffi, screenLuma, paintRect, downsample64x36 }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

describe('Win32 Fast 128x128 ROI Diff & Triple Kill-Switch Engine', () => {
  it('detects a localized 12x12 button toggle in 128x128 ROI where 64x36 full-screen downscaling misses due to dilution', async () => {
    const bounds: VirtualScreenBounds = { left: 0, top: 0, width: 1920, height: 1080 }
    const sim = createSyntheticScreenRoiFfi(1920, 1080, bounds, 240)
    // Paint an inactive 12x12 button centered around (960, 540).
    sim.paintRect(954, 534, 12, 12, 220)

    const beforeThumb = sim.downsample64x36()
    const beforeRoi = captureRoiGrayscale(960, 540, { ffi: sim.ffi })
    expect(beforeRoi).toBeDefined()
    expect(beforeRoi?.roiBounds).toEqual({ left: 896, top: 476, width: 128, height: 128 })
    expect(beforeRoi?.luma.byteLength).toBe(128 * 128)

    // Toggle the 12x12 button/checkbox state (220 -> 120).
    sim.paintRect(954, 534, 12, 12, 120)

    const afterThumb = sim.downsample64x36()
    const fullScreenMad = computeLumaMadScore(beforeThumb, afterThumb)
    expect(fullScreenMad).toBeLessThan(POST_ACTION_MAD_CHANGE_THRESHOLD) // 64x36 misses the 12x12 toggle!

    const afterRoi = captureRoiGrayscale(960, 540, { ffi: sim.ffi })
    expect(afterRoi).toBeDefined()
    const roiDiff = compareRoiGrayscale(beforeRoi!, afterRoi!)
    expect(roiDiff.changed).toBe(true)
    expect(roiDiff.changedRatio).toBeCloseTo(144 / (128 * 128), 4)
    expect(roiDiff.mad).toBeGreaterThan(fullScreenMad * 10)
    expect(roiDiff.fallbackUsed).toBe(false)

    // Static frame without visual change reports changed: false.
    const staticDiff = compareRoiGrayscale(afterRoi!, afterRoi!)
    expect(staticDiff.changed).toBe(false)
    expect(staticDiff.mad).toBe(0)
    expect(staticDiff.changedRatio).toBe(0)

    // Clamp bounds cleanly at negative multi-monitor and bottom-right edges.
    const multiBounds: VirtualScreenBounds = { left: -1280, top: 0, width: 3200, height: 1080 }
    expect(clampRoiBounds(-1275, 10, 64, multiBounds)).toEqual({ left: -1280, top: 0, width: 128, height: 128 })
    expect(clampRoiBounds(1915, 1075, 64, multiBounds)).toEqual({ left: 1792, top: 952, width: 128, height: 128 })

    // BGRA -> Grayscale ITU-R BT.601 fixed-point luma check and computeRoiPixelMad mismatch guard.
    const bgra = Uint8Array.from([0, 0, 255, 255, 0, 255, 0, 255])
    const gray = bgraToGrayscaleLuma(bgra, 2, 1)
    expect(gray[0]).toBe(76)
    expect(gray[1]).toBe(149)
    expect(computeRoiPixelMad(new Uint8Array(10), new Uint8Array(8)).mad).toBe(1)

    // Null FFI safely degrades without throwing.
    expect(captureRoiGrayscale(100, 100, { ffi: null })).toBeUndefined()
    expect(loadWin32RoiCaptureFfi({
      directRequire: () => ({ load: () => { throw new Error('missing user32/gdi32') } }),
    })).toBeNull()

    // Worker op `roi_diff_capture` + `backend.sampleRoiGrayscale` wire cleanly.
    const dispatcher = createCuaWorkerDispatcher({ win32RoiFfi: sim.ffi, fastMousePlatform: 'win32' })
    cleanups.push(async () => { await dispatcher.dispose() })
    const rawRoi = await dispatcher.dispatch({ id: 'roi-1', op: 'roi_diff_capture', params: { x: 960, y: 540, radius: 64 } })
    expect(rawRoi).toMatchObject({
      available: true,
      fallbackUsed: false,
      roiBounds: { left: 896, top: 476, width: 128, height: 128 },
    })

    const roiSampleLuma = afterRoi?.luma
    if (roiSampleLuma === undefined) throw new Error('expected captured ROI luma')
    const stubWorker = new CuaWorkerClient({ idleTimeoutMs: 0 })
    stubWorker.sampleRoiGrayscale = () => Promise.resolve({
      available: true,
      fallbackUsed: false,
      roiBounds: { left: 896, top: 476, width: 128, height: 128 },
      captureMs: 0.4,
      lumaBase64: Buffer.from(roiSampleLuma).toString('base64'),
    })
    const backend = createLocalObservationBackend({
      platform: 'win32',
      workerClient: stubWorker,
    })
    const sampled = await backend.sampleRoiGrayscale?.(960, 540, 64, new AbortController().signal)
    expect(sampled?.roiBounds).toEqual({ left: 896, top: 476, width: 128, height: 128 })
    expect(sampled?.luma.byteLength).toBe(128 * 128)
    // Confirm fallback null on Vitest when no delegate/workerClient is passed.
    const vitestBackend = createLocalObservationBackend({ platform: 'win32' })
    cleanups.push(() => {
      vitestBackend.dispose?.()
      backend.dispose?.()
      stubWorker.dispose()
      return Promise.resolve()
    })
    expect(await vitestBackend.sampleRoiGrayscale?.(960, 540, 64, new AbortController().signal)).toBeNull()
  })

  it('enforces DoubleEscDetector strict <600ms boundary, CornerSlamDetector 4-corner fail-safe, and HumanTakeoverDetector >=36px', async () => {
    // 1. DoubleEscDetector exact 600ms boundary
    const esc = new DoubleEscDetector({ windowMs: 600 })
    expect(esc.recordPress(1000)).toBe(false)
    expect(esc.recordPress(1600)).toBe(false) // exactly 600ms -> does NOT trip
    expect(esc.recordPress(2199)).toBe(true) // 599ms -> TRIPS
    esc.reset()
    expect(esc.recordPress(2300)).toBe(false)

    // 2. CornerSlamDetector across all 4 corners + negative multi-monitor bounds + toggle
    const primary: VirtualScreenBounds = { left: 0, top: 0, width: 1920, height: 1080 }
    const corner = new CornerSlamDetector({ marginPx: 4, enabled: true })
    expect(corner.isCorner({ x: 0, y: 0 }, primary)).toBe(true)
    expect(corner.isCorner({ x: 4, y: 4 }, primary)).toBe(true)
    expect(corner.isCorner({ x: 5, y: 4 }, primary)).toBe(false)
    expect(corner.isCorner({ x: 1919, y: 0 }, primary)).toBe(true)
    expect(corner.isCorner({ x: 1915, y: 4 }, primary)).toBe(true)
    expect(corner.isCorner({ x: 1914, y: 4 }, primary)).toBe(false)
    expect(corner.isCorner({ x: 0, y: 1079 }, primary)).toBe(true)
    expect(corner.isCorner({ x: 1919, y: 1079 }, primary)).toBe(true)
    expect(corner.isCorner({ x: 960, y: 540 }, primary)).toBe(false)

    const negBounds: VirtualScreenBounds = { left: -1280, top: 0, width: 3200, height: 1080 }
    expect(corner.isCorner({ x: -1278, y: 2 }, negBounds)).toBe(true)
    corner.setEnabled(false)
    expect(corner.isEnabled()).toBe(false)
    expect(corner.isCorner({ x: 0, y: 0 }, primary)).toBe(false)

    // 3. HumanTakeoverDetector >=36px threshold
    const takeover = new HumanTakeoverDetector({ thresholdPx: 36 })
    expect(takeover.hasTakenOver({ x: 535, y: 400 }, { x: 500, y: 400 })).toBe(false)
    expect(takeover.hasTakenOver({ x: 536, y: 400 }, { x: 500, y: 400 })).toBe(true)

    // 4. KillSwitchCoordinator idempotent notifications & batch integration (human takeover + double Esc)
    const trips: string[] = []
    const coord = new KillSwitchCoordinator({ virtualBounds: primary })
    const unsub = coord.onTripped((snap) => {
      trips.push(snap.reason ?? 'unknown')
    })
    coord.recordEscapeKey(100)
    expect(coord.isTripped()).toBe(false)
    coord.recordEscapeKey(550)
    expect(coord.isTripped()).toBe(true)
    expect(coord.snapshot().reason).toBe('double_esc')
    coord.trigger('manual_abort') // idempotent: stays double_esc
    expect(trips).toEqual(['double_esc'])
    unsub()
    coord.reset()
    expect(coord.isTripped()).toBe(false)

    // Human takeover mid-macro stops immediately after step 1.
    let cursorPos: FastMousePoint = { x: 100, y: 100 }
    let humanHijacked = false
    const takeoverFfi: Win32MouseFfi = {
      pointerSize: 8,
      getVirtualScreenBounds: () => primary,
      getCursorPos: () => ({ ...cursorPos }),
      sendInput: (count, buf) => {
        const last = decodeWin32MouseInput(buf, count - 1, 8)
        if ((last.dwFlags & MOUSEEVENTF_ABSOLUTE) !== 0 && !humanHijacked) {
          cursorPos = {
            x: Math.round((last.dx * 1919) / 65535),
            y: Math.round((last.dy * 1079) / 65535),
          }
          // Simulate human physically yanking cursor 120px away right after first AI step.
          humanHijacked = true
          cursorPos = { x: cursorPos.x + 120, y: cursorPos.y }
        }
        return count
      },
    }
    const batchRes = await executeFastMouseBatch(
      [
        { kind: 'click', x: 400, y: 400 },
        { kind: 'click', x: 700, y: 700 },
      ],
      takeoverFfi,
      { speedProfile: 'instant', killSwitch: coord },
    )
    expect(batchRes.aborted).toBe(true)
    expect(batchRes.abortReason).toBe('human_mouse_takeover')
    expect(batchRes.executedSteps).toBe(1)

    // Double Esc polled via GetAsyncKeyState trips macro on second rising edge.
    coord.reset()
    let escState = 0
    let escChecks = 0
    const escFfi: Win32MouseFfi = {
      pointerSize: 8,
      getVirtualScreenBounds: () => primary,
      getCursorPos: () => ({ x: 500, y: 500 }),
      getAsyncKeyState: () => {
        escChecks += 1
        // Rising edges on check 2 (down) -> check 3 (up) -> check 4 (down)
        escState = escChecks === 2 || escChecks === 4 ? 0x8000 : 0
        return escState
      },
      sendInput: count => count,
    }
    const escRes = await executeFastMouseBatch(
      [
        { kind: 'move', x: 500, y: 500 },
        { kind: 'move', x: 510, y: 500 },
        { kind: 'move', x: 520, y: 500 },
        { kind: 'move', x: 530, y: 500 },
      ],
      escFfi,
      { speedProfile: 'instant', killSwitch: coord },
    )
    expect(escRes.aborted).toBe(true)
    expect(escRes.abortReason).toBe('double_esc')
  })
})
