import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PHYSICS, MAX_THROW_SPEED, SQ_MAX_SQUASH, clampBoxToSpace, estimateReleaseVelocity, landingSquash,
  planBidirectionalTravel, planTravel, resolveContact, slingshotPower, slingshotVelocity, softClampSpeed, springStep,
  squashScale, throwBounds, throwSpace, throwStep, throwStepRegion, throwSubsteps, throwVelocity,
  toPhysicsParams, trimTrail, type DragSample, type PhysicsParams, type Rect,
} from '../src/client/pet-motion/index.ts'
import { isDizzyImpact } from '../src/client/pet-motion-runner.ts'

const physics = (over: Partial<PhysicsParams> = {}): PhysicsParams => ({ ...DEFAULT_PHYSICS, gravity: 0, ...over })
const sample = (t: number, x: number, y: number): DragSample => ({ t, x, y })

describe('甩抛初速估算（原件 release.ts 向量）', () => {
  it('慢速与停顿都按原地放下，不抛', () => {
    expect(estimateReleaseVelocity([sample(900, 500, 500), sample(950, 502, 500)], 950, physics())).toBeNull()
    expect(estimateReleaseVelocity([sample(520, 500, 500)], 1000, physics())).toBeNull()
    expect(estimateReleaseVelocity([], 1000, physics())).toBeNull()
  })

  it('快甩方向取窗口首末点，速度走软钳速', () => {
    const fast = estimateReleaseVelocity([sample(950, 500, 500), sample(970, 600, 500), sample(990, 700, 500)], 1000, physics())
    expect(fast).not.toBeNull()
    expect(fast!.vx).toBeCloseTo(2702.3, 0)
    expect(fast!.vy).toBeCloseTo(0, 6)
    const horizontal = estimateReleaseVelocity([sample(950, 700, 500), sample(970, 600, 500), sample(990, 500, 500)], 1000, physics())
    const vertical = estimateReleaseVelocity([sample(950, 500, 700), sample(970, 500, 600), sample(990, 500, 500)], 1000, physics())
    expect(horizontal?.vx).toBeCloseTo(-2702.3, 0)
    expect(vertical?.vy).toBeCloseTo(-2702.3, 0)
  })

  it('末段加速获得有限增益，采样窗口只保留最近 200ms', () => {
    const accelerated = estimateReleaseVelocity([sample(900, 500, 500), sample(920, 510, 500), sample(940, 540, 500)], 940, physics())
    expect(accelerated!.vx).toBeCloseTo(1534.488, 2)
    expect(trimTrail([sample(0, 0, 0), sample(850, 0, 0), sample(900, 0, 0)], 1000)).toHaveLength(2)
  })

  it('throwPower 线性缩放初速与死区', () => {
    const trail = [sample(950, 500, 500), sample(970, 600, 500), sample(990, 700, 500)]
    const strong = estimateReleaseVelocity(trail, 1000, physics({ throwPower: 0.5 }))
    expect(strong!.vx).toBeCloseTo(1351.15, 0)
    expect(estimateReleaseVelocity(trail, 1000, physics({ throwPower: 0.01 }))).toBeNull()
  })
})

describe('弹簧、弹弓与软限速', () => {
  it('过阻尼弹簧首帧速度与位移与原件一致', () => {
    const v = springStep(0, 0, 100, 1 / 60)
    expect(v).toBeCloseTo(333.333, 3)
    expect(v / 60).toBeCloseTo(5.5556, 3)
  })

  it('软限速单调且渐近不超过 3600', () => {
    expect(softClampSpeed(0)).toBe(0)
    expect(softClampSpeed(1200)).toBeCloseTo(1020.487, 3)
    expect(softClampSpeed(1e9)).toBeLessThanOrEqual(MAX_THROW_SPEED)
    expect(softClampSpeed(10)).toBeLessThan(softClampSpeed(20))
  })

  it('弹弓力度只看拉距，方向与拉向相反，无软钳速', () => {
    expect(slingshotPower(100, 462)).toBeCloseTo(0.36075, 5)
    const right = slingshotVelocity(0, slingshotPower(100, 462), 1)
    expect(right.vx).toBeCloseTo(432.9, 1)
    expect(right.vy).toBeCloseTo(0, 6)
    const up = slingshotVelocity(90, 1, 1)
    expect(up.vx).toBeCloseTo(0, 6)
    expect(up.vy).toBeCloseTo(-1200, 6)
    expect(slingshotPower(0, 462)).toBe(0)
  })

  it('抛掷指令角度约定：0 正右、90 向上', () => {
    expect(throwVelocity(0, 1).vx).toBeCloseTo(1020.487, 3)
    expect(throwVelocity(90, 1).vy).toBeCloseTo(-1020.487, 3)
    expect(throwVelocity(180, 1).vx).toBeCloseTo(-1020.487, 3)
  })
})

describe('接触与飞行积分（原件 contact/throw 向量）', () => {
  const bounds = throwBounds({ W: 1920, H: 1080, size: 320, sideAllow: 0 })

  it('撞左墙法向反弹、切向只按摩擦衰减', () => {
    const hit = throwStep({ x: 1, y: 100, vx: -500, vy: 0 }, 0.01, bounds, physics())
    expect(hit.x).toBeCloseTo(0, 6)
    expect(hit.vx).toBeCloseTo(390, 6)
    expect(hit.vy).toBeCloseTo(0, 6)
    expect(hit.hit).toEqual({ edge: 'left', speed: 500 })
    const corner = throwStep({ x: 1, y: 100, vx: -500, vy: 300 }, 0.01, bounds, physics())
    expect(corner.vx).toBeCloseTo(390, 6)
    expect(corner.vy).toBeCloseTo(292.5, 6)
  })

  it('撞顶按恢复系数反弹并受重力影响', () => {
    const hit = throwStep({ x: 100, y: 1, vx: 0, vy: -500 }, 0.01, bounds, physics({ gravity: 1400 }))
    expect(hit.y).toBe(0)
    expect(hit.vy).toBeCloseTo(379.08, 2)
    expect(hit.hit?.edge).toBe('ceiling')
  })

  it('topBounce=false 时不夹不弹，靠重力落回', () => {
    const hit = throwStep({ x: 100, y: 1, vx: 0, vy: -500 }, 0.01, bounds, physics({ gravity: 1400, ceilingBounce: false }))
    expect(hit.y).toBeLessThan(0)
    expect(hit.vy).toBeCloseTo(-486, 6)
    expect(hit.bounced).toBe(false)
  })

  it('落地夹回边界并按法向反弹，切向摩擦衰减', () => {
    const floor = throwBounds({ W: 640, H: 720, size: 320, sideAllow: 0 })
    const hit = throwStep({ x: 100, y: 535, vx: 0, vy: 600 }, 0.02, floor, physics({ gravity: 1400 }))
    expect(hit.y).toBe(floor.maxY)
    expect(hit.vy).toBeCloseTo(-489.84, 2)
    expect(hit.hit?.edge).toBe('floor')
    const sliding = throwStep({ x: 100, y: floor.maxY, vx: 10, vy: 0 }, 1 / 60, floor, physics())
    expect(sliding.vx).toBeCloseTo(9.583, 3)
    expect(sliding.atRest).toBe(true)
  })

  it('单帧按位移拆步，极端速度也不跳过落地', () => {
    expect(throwSubsteps(300, 0, 1 / 60)).toBe(1)
    expect(throwSubsteps(8000, 0, 1 / 60)).toBe(17)
    expect(throwSubsteps(1e6, 0, 1 / 60)).toBe(64)
  })

  it('落地挤压按冲击速度映射，曲线有界且带回弹', () => {
    expect(landingSquash(0)).toBeCloseTo(0.8, 6)
    expect(landingSquash(300)).toBeCloseTo(0.8, 6)
    expect(landingSquash(1500)).toBeCloseTo(SQ_MAX_SQUASH, 6)
    expect(landingSquash(9999)).toBeLessThanOrEqual(0.8)
    expect(squashScale(0, 0.55)).toBe(1)
    expect(squashScale(0.45, 0.55)).toBeCloseTo(0.55, 6)
    expect(squashScale(1, 0.55)).toBeCloseTo(1, 6)
    expect(squashScale(0.7, 0.55)).toBeLessThanOrEqual(1.12)
  })
})

describe('逐屏边界与跨屏（原件 throwStepRegion）', () => {
  const areas: Rect[] = [
    { x: 0, y: 0, width: 1920, height: 1080 },
    { x: -1280, y: 0, width: 1280, height: 1080 },
  ]
  const space = throwSpace({ areas, panels: areas, size: 320, sideAllow: 0 })

  it('左侧还有屏时放行，不把屏缝当墙', () => {
    const hit = throwStepRegion({ x: 0, y: 100, vx: -100, vy: 0 }, 0.05, space, physics())
    expect(hit.bounced).toBe(false)
    expect(hit.x).toBeLessThan(0)
  })

  it('锁定屏时屏缝就是墙', () => {
    const hit = throwStepRegion({ x: 0, y: 100, vx: -100, vy: 0 }, 0.05, space, physics(), 0)
    expect(hit.bounced).toBe(true)
    expect(hit.x).toBeCloseTo(0, 6)
    expect(hit.vx).toBeGreaterThan(0)
  })

  it('负坐标副屏按自身工作区计算边界', () => {
    const hit = throwStepRegion({ x: -1279, y: 100, vx: -500, vy: 0 }, 0.01, space, physics())
    expect(hit.bounced).toBe(true)
    expect(hit.x).toBe(-1280)
    expect(hit.hit?.edge).toBe('left')
  })

  it('上下相邻屏之间继续下落，不误判为地面', () => {
    const vertical: Rect[] = [
      { x: 0, y: 0, width: 1920, height: 1080 },
      { x: 0, y: 1080, width: 1920, height: 1080 },
    ]
    const stacked = throwSpace({ areas: vertical, panels: vertical, size: 320, sideAllow: 0 })
    const hit = throwStepRegion({ x: 100, y: 900, vx: 0, vy: 500 }, 0.05, stacked, physics({ gravity: 0 }))
    expect(hit.bounced).toBe(false)
    expect(hit.y).toBeGreaterThan(900)
  })

  it('重力参数来自 PetProfile.physics', () => {
    expect(toPhysicsParams({
      gravity: 900, elasticity: 0.4, friction: 1.2, force: 2, topBounce: false, petCollision: false,
      collisionShake: false, tiltGravity: false, shakeThrow: false,
    }))
      .toEqual({ gravity: 900, restitution: 0.4, groundFriction: 1.2, ceilingBounce: false, throwPower: 2 })
  })

  it('resolveContact 法向低于 40 即贴住', () => {
    expect(resolveContact({ vx: -30, vy: 0 }, 'left', DEFAULT_PHYSICS, 0.01).vx).toBe(0)
    expect(resolveContact({ vx: 0, vy: -30 }, 'floor', DEFAULT_PHYSICS, 0.01).vy).toBe(0)
  })
})

describe('走位规划（原件 planMove）', () => {
  const areas: Rect[] = [{ x: 0, y: 0, width: 1920, height: 1080 }]
  const base = {
    centerX: 960, centerY: 400, areas, bodyWidth: 240, margin: 20, dir: 1 as const, minDist: 60, maxDist: 240, random: () => 0.5,
  }

  it('距离按宠物尺寸缩放并检查两侧身体缘加 margin', () => {
    const plan = planTravel({ ...base, minDist: 120, maxDist: 120 })
    expect(plan!.targetCenterX).toBe(1080)
    expect(planTravel({ ...base, centerX: 1890 })).toBeNull()
    expect(planTravel({ ...base, centerX: -100 })).toBeNull()
  })

  it('落在屏幕空洞里的目标不可达', () => {
    const split: Rect[] = [
      { x: 0, y: 0, width: 800, height: 1080 },
      { x: 1200, y: 0, width: 720, height: 1080 },
    ]
    expect(planTravel({ ...base, centerX: 700, areas: split, minDist: 240, maxDist: 240 })).toBeNull()
  })

  it('双向规划在首选方向撞边时自动折返，双向均无空间时返回 null', () => {
    const reversed = planBidirectionalTravel({ ...base, centerX: 1780, dir: 1, minDist: 120, maxDist: 120 })
    expect(reversed).toEqual({ dir: -1, distance: 120, targetCenterX: 1660 })

    const narrow: Rect[] = [{ x: 0, y: 0, width: 320, height: 1080 }]
    expect(planBidirectionalTravel({ ...base, areas: narrow, centerX: 160, minDist: 120, maxDist: 120 })).toBeNull()
  })
})

describe('身体盒多屏裁剪（clampBoxToSpace）', () => {
  const dualAreas: Rect[] = [
    { x: 0, y: 0, width: 1920, height: 1040 },
    { x: 1920, y: 200, width: 1280, height: 840 },
  ]
  const dualPanels: Rect[] = [
    { x: 0, y: 0, width: 1920, height: 1080 },
    { x: 1920, y: 200, width: 1280, height: 880 },
  ]
  const space = throwSpace({ areas: dualAreas, panels: dualPanels, size: 462, height: 260, sideAllow: 0 })

  it('lockScreen=-1 允许跨相邻屏缝，并阻止拖入屏外或异形空洞', () => {
    expect(clampBoxToSpace(space, 1750, 400, -1)).toEqual({ x: 1750, y: 400 })
    expect(clampBoxToSpace(space, -300, 400, -1)).toEqual({ x: 0, y: 400 })
    expect(clampBoxToSpace(space, 4000, 400, -1)).toEqual({ x: 3200 - 462, y: 400 })
    // 副屏上方 [1920..3200, 0..200] 为异形空洞：沿 y=50 拖入时被裁剪到工作区并集内
    const inHole = clampBoxToSpace(space, 2200, 50, -1)
    expect(inHole.y).toBeGreaterThanOrEqual(200)
  })

  it('lockScreen>=0 与落地身体盒完全一致（零 101px 偏差）', () => {
    const locked = clampBoxToSpace(space, 2400, 900, 0)
    expect(locked).toEqual({ x: 1920 - 462, y: 1040 - 260 })
  })
})

describe('撞击晕眩阈值（isDizzyImpact）', () => {
  it('普通落地（<1500）与轻撞墙（<1100）不触发晕眩，猛摔/猛撞墙才触发', () => {
    expect(isDizzyImpact({ edge: 'floor', speed: 650 })).toBe(false)
    expect(isDizzyImpact({ edge: 'floor', speed: 1100 })).toBe(false)
    expect(isDizzyImpact({ edge: 'floor', speed: 1499 })).toBe(false)
    expect(isDizzyImpact({ edge: 'floor', speed: 1500 })).toBe(true)

    expect(isDizzyImpact({ edge: 'left', speed: 650 })).toBe(false)
    expect(isDizzyImpact({ edge: 'right', speed: 1099 })).toBe(false)
    expect(isDizzyImpact({ edge: 'left', speed: 1100 })).toBe(true)
    expect(isDizzyImpact({ edge: 'ceiling', speed: 1100 })).toBe(true)
  })
})
