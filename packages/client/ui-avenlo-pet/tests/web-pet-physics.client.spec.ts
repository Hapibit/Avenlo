// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { clampDraggedBounds } from '../src/client/web-pet-carrier-geometry.ts'
import {
  computeWebThrowBounds,
  DEFAULT_WEB_PHYSICS,
  estimateReleaseVelocity,
  springStep,
  throwStep,
  toWebPhysicsParams,
} from '../src/client/web-pet-physics.ts'

describe('web-pet-physics & unified drag bounds', () => {
  it('springStep is unconditionally stable without overshoot or reversal for force in [0, 100]', () => {
    const forces = [0, 0.5, 1, 5, 25, 100]
    const dts = [1 / 120, 1 / 60, 1 / 30, 0.1]
    for (const force of forces) {
      for (const dt of dts) {
        let x = 100
        let v = 4000 // large stale velocity must not cause overshoot
        const target = 400
        for (let step = 0; step < 30; step += 1) {
          const prev = x
          v = springStep(v, x, target, dt, force)
          x += v * dt
          expect(Number.isFinite(v)).toBe(true)
          expect(Number.isFinite(x)).toBe(true)
          expect(x).toBeGreaterThanOrEqual(prev - 1e-9)
          expect(x).toBeLessThanOrEqual(target + 1e-9)
        }
        expect(x).toBeGreaterThan(395)
      }
    }
    expect(springStep(5000, 400, 400, 1 / 60, 1)).toBe(0)
  })

  it('estimateReleaseVelocity returns null for slow drags, decelerated stops, and stale releases even with high throwPower', () => {
    const highPower = toWebPhysicsParams({ ...DEFAULT_WEB_PHYSICS, force: 50 })
    const slowTrail = [
      { t: 1000, x: 200, y: 300 },
      { t: 1040, x: 210, y: 300 },
      { t: 1080, x: 220, y: 300 },
      { t: 1120, x: 230, y: 300 },
    ]
    expect(estimateReleaseVelocity(slowTrail, 1130, highPower)).toBeNull()

    const deceleratedTrail = [
      { t: 1000, x: 200, y: 300 },
      { t: 1030, x: 260, y: 300 },
      { t: 1070, x: 264, y: 300 },
    ]
    expect(estimateReleaseVelocity(deceleratedTrail, 1080, toWebPhysicsParams())).toBeNull()

    const fastFlick = [
      { t: 1000, x: 600, y: 400 },
      { t: 1020, x: 540, y: 360 },
      { t: 1044, x: 420, y: 280 },
    ]
    expect(estimateReleaseVelocity(fastFlick, 1180, toWebPhysicsParams())).toBeNull()
    const launch = estimateReleaseVelocity(fastFlick, 1054, toWebPhysicsParams())
    expect(launch).not.toBeNull()
    expect(launch?.vx).toBeLessThan(-500)
  })

  it('throwStep never marks atRest on side walls or ceiling while gravity > 0, and settles cleanly on floor', () => {
    const bounds = computeWebThrowBounds(160, 120, 1280, 800)
    const physics = toWebPhysicsParams(DEFAULT_WEB_PHYSICS)

    const leftWall = throwStep({ x: bounds.minX - 2, y: 200, vx: -10, vy: -5 }, 1 / 60, bounds, physics)
    expect(leftWall.contacts).toContain('left')
    expect(leftWall.atRest).toBe(false)

    const rightWall = throwStep({ x: bounds.maxX + 2, y: 200, vx: 10, vy: -5 }, 1 / 60, bounds, physics)
    expect(rightWall.contacts).toContain('right')
    expect(rightWall.atRest).toBe(false)

    const ceiling = throwStep({ x: 400, y: bounds.minY - 2, vx: 5, vy: -25 }, 1 / 60, bounds, physics)
    expect(ceiling.contacts).toContain('ceiling')
    expect(ceiling.atRest).toBe(false)

    const floor = throwStep({ x: 400, y: bounds.maxY, vx: 4, vy: 5 }, 1 / 60, bounds, physics)
    expect(floor.contacts).toContain('floor')
    expect(floor.atRest).toBe(true)

    const zeroG = toWebPhysicsParams({ ...DEFAULT_WEB_PHYSICS, gravity: 0 })
    const zeroGWall = throwStep({ x: bounds.minX - 2, y: 200, vx: -10, vy: 2 }, 1 / 60, bounds, zeroG)
    expect(zeroGWall.contacts).toContain('left')
    expect(zeroGWall.atRest).toBe(true)
  })

  it('clampDraggedBounds aligns with computeWebThrowBounds using stage metrics and avoids composer/hero teleports', () => {
    const prevW = window.innerWidth
    const prevH = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 900 })
    try {
      const composer = {
        x: 320, y: 500, left: 320, top: 500, right: 1120, bottom: 680, width: 800, height: 180, toJSON: () => ({}),
      } as DOMRect
      const hero = {
        x: 520, y: 320, left: 520, top: 320, right: 920, bottom: 380, width: 400, height: 60, toJSON: () => ({}),
      } as DOMRect

      // Dropping near composer/hero keeps user position instead of teleporting -311px into sidebar
      const dropped = clampDraggedBounds(196, 620, 560, composer, undefined, hero, { width: 247, height: 139 })
      expect(dropped.x).toBe(620)
      expect(dropped.y).toBe(560)

      // Dropping near viewport edges clamps to exact computeWebThrowBounds using measured stageW/H
      const expectedBounds = computeWebThrowBounds(247, 139, 1440, 900)
      const clippedFar = clampDraggedBounds(196, 2216, 1200, composer, undefined, hero, { width: 247, height: 139 })
      expect(clippedFar.x).toBe(expectedBounds.maxX)
      expect(clippedFar.y).toBe(expectedBounds.maxY)

      const clippedNeg = clampDraggedBounds(196, -128, -80, composer, undefined, hero, { width: 247, height: 139 })
      expect(clippedNeg.x).toBe(expectedBounds.minX)
      expect(clippedNeg.y).toBe(expectedBounds.minY)
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevW })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevH })
    }
  })

  it('computeWebThrowBounds honors minLeftPx and rootWidth without negative minX dock clipping', () => {
    // Legacy signature remains 100% compatible
    const legacy = computeWebThrowBounds(196, 196, 1440, 900)
    expect(legacy.minX).toBe(12)
    expect(legacy.maxX).toBe(1440 - 196 - 12)

    // With rootWidth (e.g. 252px dock) and stage offsetLeft=36: never produces minX=-24
    const withDock = computeWebThrowBounds(196, 196, 1440, 900, false, 36, 0, 0, 252)
    expect(withDock.minX).toBe(12)
    expect(withDock.maxX).toBe(1440 - 252 - 12)

    // With rootWidth only (minLeftPx omitted): still keeps non-negative minX and clamps by rootWidth
    const rootOnly = computeWebThrowBounds(196, 196, 1440, 900, false, 36, 0, undefined, 252)
    expect(rootOnly.minX).toBe(12)
    expect(rootOnly.maxX).toBe(1440 - 252 - 12)

    // With expanded 280px left sidebar (minLeftPx = 296) and 252px dock rootWidth
    const withLeftSidebar = computeWebThrowBounds(196, 196, 1440, 900, false, 36, 0, 296, 252)
    expect(withLeftSidebar.minX).toBe(296)
    expect(withLeftSidebar.maxX).toBe(1440 - 252 - 12)

    // In jsdom where root.offsetWidth === 0, safely falls back to stageW while preserving minLeftPx
    const jsdomFallback = computeWebThrowBounds(196, 196, 1440, 900, false, 36, 0, 296, 0)
    expect(jsdomFallback.minX).toBe(296)
    expect(jsdomFallback.maxX).toBe(1440 - 196 - 12)
  })
})
