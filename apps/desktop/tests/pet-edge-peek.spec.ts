import { describe, expect, it } from 'vitest'
import {
  EDGE_ENGAGE_EXPOSURE,
  EDGE_ENTER_MS,
  EDGE_IDLE_MS,
  EDGE_PEEK_EXPOSURE,
  EDGE_PROBE_ANGLE,
  EDGE_RETURN_MS,
  EDGE_STRAIGHTEN_MS,
  createPetEdgePeekController,
  detectEdgeSide,
  easedProgress,
  probeWindowX,
  rotatedRegionBounds,
  type PetEdgePeekPose,
} from '../src/client/pet-edge-peek.ts'

describe('pet-edge-peek 6-state probe & geometry', () => {
  it('matches edge_probe.py constants and geometry formulas', () => {
    expect(EDGE_PROBE_ANGLE).toBe(45)
    expect(EDGE_PEEK_EXPOSURE).toBe(0.55)
    expect(EDGE_ENGAGE_EXPOSURE).toBe(1)
    expect(easedProgress(0, 300)).toBe(0)
    expect(easedProgress(300, 300)).toBe(1)
    expect(easedProgress(150, 300)).toBeCloseTo(0.875, 4)

    const visLocal = { x: 80, y: 20, width: 160, height: 280 }
    const pivot = { x: 0, y: 0, width: 320, height: 320 }
    const workArea = { x: 0, y: 0, width: 1920, height: 1080 }
    expect(rotatedRegionBounds(visLocal, pivot, 0)).toEqual(visLocal)
    const rotated = rotatedRegionBounds(visLocal, pivot, 45)
    expect(rotated.width).toBeGreaterThan(visLocal.width)

    expect(probeWindowX('left', 0.55, visLocal, workArea)).toBe(-152)
    expect(probeWindowX('right', 0.55, visLocal, workArea)).toBe(1752)
    expect(probeWindowX('left', 0.82, visLocal, workArea)).toBe(-109)
    expect(probeWindowX('right', 0.82, visLocal, workArea)).toBe(1709)

    expect(detectEdgeSide({ x: -80, y: 100 }, visLocal, workArea, 'auto')).toBe('left')
    expect(detectEdgeSide({ x: 1680, y: 100 }, visLocal, workArea, 'auto')).toBe('right')
    expect(detectEdgeSide({ x: 500, y: 100 }, visLocal, workArea, 'auto')).toBeNull()
    expect(detectEdgeSide({ x: 1680, y: 100 }, visLocal, workArea, 'left')).toBeNull()
  })

  it('transitions cleanly across NORMAL, PROBED, PEEK_ENTER, PEEKING, PEEK_EXIT, and SUPPRESSED', () => {
    let clockMs = 1000
    const poses: PetEdgePeekPose[] = []
    const restored: number[] = []
    let nextFrameId = 1
    const pendingFrames = new Map<number, () => void>()
    const ctrl = createPetEdgePeekController({
      now: () => clockMs,
      requestFrame: (cb) => {
        const id = nextFrameId++
        pendingFrames.set(id, cb)
        return id
      },
      cancelFrame: (id) => {
        pendingFrames.delete(id)
      },
      onPose: (pose) => { poses.push(pose) },
      onRestore: (x) => { restored.push(x) },
    })

    expect(ctrl.getState()).toBe('NORMAL')
    ctrl.setEnabled(true, 'auto')

    const workArea = { x: 0, y: 0, width: 1920, height: 1080 }
    const bodyLocal = { x: 80, y: 20, width: 160, height: 280 }
    expect(ctrl.evaluateEdge({
      windowX: -80,
      windowY: 200,
      windowWidth: 320,
      windowHeight: 320,
      bodyLocal,
      workArea,
    })).toBe(true)
    expect(ctrl.getState()).toBe('PROBED')
    expect(ctrl.getSide()).toBe('left')

    // First tick starts PEEK_ENTER
    clockMs += 16
    ctrl.tick(clockMs)
    expect(ctrl.getState()).toBe('PEEK_ENTER')

    // Completing EDGE_ENTER_MS reaches PEEKING at +45deg and 0.55 exposure
    clockMs += EDGE_ENTER_MS
    ctrl.tick(clockMs)
    expect(ctrl.getState()).toBe('PEEKING')
    expect(ctrl.getAngleDeg()).toBeCloseTo(45, 4)
    expect(ctrl.getExposure()).toBeCloseTo(0.55, 4)

    // Click engages PEEK_EXIT straightening to 0deg and 1 exposure
    expect(ctrl.onClick()).toBe(true)
    expect(ctrl.getState()).toBe('PEEK_EXIT')
    clockMs += EDGE_STRAIGHTEN_MS
    ctrl.tick(clockMs)
    expect(ctrl.getState()).toBe('PEEK_EXIT')
    expect(ctrl.getAngleDeg()).toBeCloseTo(0, 4)
    expect(ctrl.getExposure()).toBeCloseTo(1, 4)

    // After EDGE_IDLE_MS without interaction, returns to PEEK_ENTER -> PEEKING
    clockMs += EDGE_IDLE_MS
    ctrl.tick(clockMs)
    expect(ctrl.getState()).toBe('PEEK_ENTER')
    clockMs += EDGE_ENTER_MS
    ctrl.tick(clockMs)
    expect(ctrl.getState()).toBe('PEEKING')
    expect(ctrl.getAngleDeg()).toBeCloseTo(45, 4)

    // Suppression freezes PEEKING into SUPPRESSED, restores windowX on-screen, and resumes back to PEEKING
    ctrl.setSuppressed(true)
    expect(ctrl.getState()).toBe('SUPPRESSED')
    expect(ctrl.getAngleDeg()).toBe(0)
    expect(poses.at(-1)?.windowX).toBe(-80)
    ctrl.setSuppressed(false)
    expect(ctrl.getState()).toBe('PEEKING')
    expect(ctrl.getAngleDeg()).toBeCloseTo(45, 4)

    // Exiting transitions through PEEK_EXIT back to NORMAL and restores window X
    ctrl.exit(true)
    expect(ctrl.getState()).toBe('PEEK_EXIT')
    clockMs += EDGE_RETURN_MS
    ctrl.tick(clockMs)
    expect(ctrl.getState()).toBe('NORMAL')
    expect(ctrl.getAngleDeg()).toBe(0)
    expect(ctrl.getExposure()).toBe(1)
    expect(restored).toEqual([-80])
    expect(poses.some(p => p.state === 'PEEKING')).toBe(true)
    ctrl.dispose()
  })

  it('skips interior multi-monitor shared seams while allowing outer edges and L-shaped overhangs', () => {
    const leftScreen = { x: 0, y: 0, width: 1920, height: 1080 }
    const rightScreen = { x: 1920, y: 0, width: 1920, height: 768 }
    const screens = [leftScreen, rightScreen]
    const bodyLocal = { x: 80, y: 20, width: 160, height: 200 }

    // Right edge of leftScreen at y=200 adjoins rightScreen -> interior seam, must NOT trigger peek
    expect(detectEdgeSide({ x: 1680, y: 200 }, bodyLocal, leftScreen, 'auto', 2, screens)).toBeNull()
    // Left edge of rightScreen at y=200 adjoins leftScreen -> interior seam, must NOT trigger peek
    expect(detectEdgeSide({ x: 1840, y: 200 }, bodyLocal, rightScreen, 'auto', 2, screens)).toBeNull()
    // Left edge of leftScreen -> outer edge, triggers left peek
    expect(detectEdgeSide({ x: -80, y: 200 }, bodyLocal, leftScreen, 'auto', 2, screens)).toBe('left')
    // Right edge of rightScreen -> outer edge, triggers right peek
    expect(detectEdgeSide({ x: 3600, y: 200 }, bodyLocal, rightScreen, 'auto', 2, screens)).toBe('right')
    // Right edge of leftScreen below rightScreen's bottom (y=800..1000) -> outer L-overhang, triggers right peek
    expect(detectEdgeSide({ x: 1680, y: 800 }, bodyLocal, leftScreen, 'auto', 2, screens)).toBe('right')
  })

  it('does not trigger edge-peek from windowWidth alone when bodyLocal is inside the workArea', () => {
    const ctrl = createPetEdgePeekController()
    ctrl.setEnabled(true, 'auto')
    const workArea = { x: 0, y: 0, width: 1920, height: 1080 }
    const bodyLocal = { x: 100, y: 50, width: 120, height: 220 }
    // Window left edge x=0 touches workArea.x, but bodyLeft = 0 + 100 = 100 is well inside -> must NOT peek
    expect(ctrl.evaluateEdge({
      windowX: 0,
      windowY: 200,
      windowWidth: 320,
      windowHeight: 320,
      bodyLocal,
      workArea,
    })).toBe(false)
    expect(ctrl.getState()).toBe('NORMAL')
    ctrl.dispose()
  })
})
