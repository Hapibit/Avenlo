/**
 * 网页端桌宠运动与抛掷物理引擎（移植自桌面端 `apps/desktop/src/client/pet-motion/`）。
 * 纯函数实现：甩抛初速估算、双击弹弓拉射、重力与子步积分、四边碰撞反弹/切向摩擦、
 * Q 弹落地挤压曲线以及视口内自主走位规划。
 */
import type { PetMovement, PetPhysics } from '@deepseek-ai/dsh-avenlo-pet/types'

/** 指针移动超过该阈值（px）后进入拖拽态。 */
export const DRAG_THRESHOLD = 5
/** 拖拽结束后短暂抑制点击触发的时长（ms）。 */
export const JUST_DRAGGED_MS = 100
/** 双击第二下按住进入弹弓模式的最大按下间隔（ms）。 */
export const SLINGSHOT_DOUBLE_MS = 300
/** 拖拽弹簧刚度（与原版 dsh-pet `SPRING_K` 一致）。 */
export const SPRING_K = 200
/** 拖拽弹簧阻尼（与原版 dsh-pet `SPRING_C` 一致，过阻尼不回弹抖动）。 */
export const SPRING_C = 30
/** 走位距离换算基准宽度（px）。 */
export const PET_REF_WIDTH = 462
/** 拖拽轨迹采样保留窗口（ms）。 */
export const TRAIL_KEEP_MS = 200
/** 释放初速估算采样窗口（ms）。 */
export const RELEASE_WINDOW_MS = 150
/** 松手前停顿超过该时长即温柔放下（ms）。 */
export const RELEASE_STALE_MS = 150
/** 有效采样窗口下限（ms）。 */
export const MIN_SPAN_MS = 20
/** 分段采样最小间隔（ms），避免高回报率鼠标抖动。 */
export const SEG_MIN_DT_MS = 8
/** 低于此速度视为温柔放下而非抛掷（px/s）。 */
export const DEAD_ZONE_SPEED = 320
/** 甩出速度软上限（px/s）。 */
export const MAX_THROW_SPEED = 3600
/** 峰值速度混合权重。 */
export const PEAK_WEIGHT = 0.5
/** 末段加速度参考值（px/s²）。 */
export const ACCEL_REF = 8000
/** 末段加速度最大增益比例。 */
export const ACCEL_GAIN_MAX = 0.6
/** 单帧积分最大 dt（s）。 */
export const MAX_STEP_DT = 0.05
/** 碰边默认挤压比例。 */
export const SQ_SQUASH = 0.55
/** 挤压回弹动画时长（ms）。 */
export const SQ_DURATION_MS = 220
/** 轻落冲击速度下限（px/s）。 */
export const SQ_SOFT_SPEED = 300
/** 重砸冲击速度上限（px/s）。 */
export const SQ_HARD_SPEED = 1500
/** 最大挤压幅度。 */
export const SQ_MAX_SQUASH = 0.55
/** 1 倍力度锚点初速（px/s）。 */
export const THROW_SPEED_ANCHOR = 1200
/** 弹弓 1 倍力度参考拉距（相对宠物宽度）。 */
export const SLINGSHOT_REF_RATIO = 0.6
/** 积分单子步最大允许位移（px）。 */
export const SUBSTEP_PX = 8
/** 单帧最大子步数。 */
export const SUBSTEP_MAX = 64
/** 法向速度低于该值则贴边静止（px/s）。 */
export const REST_NORMAL = 40
/** 切向速度低于该值则认为已静止（px/s）。 */
export const REST_TANGENT = 15
/** 判静止法向容差（px/s）。 */
export const REST_NORMAL_EPS = 1
/** 空中接住飞行宠物触发计分的最低速率（px/s）。 */
export const SCORE_MIN_SPEED = 400
const SCORE_SPEED_PER_POINT = 100

/** 网页端默认桌宠物理配置（与桌面端默认参数一致）。 */
export const DEFAULT_WEB_PHYSICS: PetPhysics = {
  gravity: 1400,
  elasticity: 0.78,
  friction: 2.5,
  force: 1,
  topBounce: true,
  petCollision: true,
  collisionShake: true,
  tiltGravity: true,
  shakeThrow: true,
}

/** 归一化后的抛掷物理参数。 */
export interface WebPhysicsParams {
  readonly gravity: number
  readonly restitution: number
  readonly groundFriction: number
  readonly ceilingBounce: boolean
  readonly throwPower: number
}

/** 单次拖拽指针轨迹采样。 */
export interface WebDragSample {
  readonly t: number
  readonly x: number
  readonly y: number
}

/** 四边接触面标识。 */
export type WebContactEdge = 'left' | 'right' | 'ceiling' | 'floor'

/** 视口抛掷包围盒左上角允许活动范围。 */
export interface WebThrowBounds {
  readonly minX: number
  readonly minY: number
  readonly maxX: number
  readonly maxY: number
}

/** 抛体瞬时位置与速度状态。 */
export interface WebThrowState {
  readonly x: number
  readonly y: number
  readonly vx: number
  readonly vy: number
}

/** 本步最重碰撞面与冲击法向速度。 */
export interface WebThrowHit {
  readonly edge: WebContactEdge
  readonly speed: number
}

/** 单步物理推进结果。 */
export interface WebThrowStepResult extends WebThrowState {
  readonly bounced: boolean
  readonly atRest: boolean
  readonly hit: WebThrowHit | null
  readonly contacts: readonly WebContactEdge[]
}

const CONTACT_NORMALS: Readonly<Record<WebContactEdge, { readonly nx: number; readonly ny: number }>> = {
  left: { nx: 1, ny: 0 },
  right: { nx: -1, ny: 0 },
  ceiling: { nx: 0, ny: 1 },
  floor: { nx: 0, ny: -1 },
}

/** 将 `PetPhysics` 映射为抛掷物理参数。 */
export function toWebPhysicsParams(physics: PetPhysics = DEFAULT_WEB_PHYSICS): WebPhysicsParams {
  return {
    gravity: Number.isFinite(physics.gravity) && physics.gravity >= 0 ? physics.gravity : DEFAULT_WEB_PHYSICS.gravity,
    restitution: Number.isFinite(physics.elasticity) ? Math.max(0, Math.min(0.98, physics.elasticity)) : DEFAULT_WEB_PHYSICS.elasticity,
    groundFriction: Number.isFinite(physics.friction) && physics.friction >= 0 ? physics.friction : DEFAULT_WEB_PHYSICS.friction,
    ceilingBounce: physics.topBounce !== false,
    throwPower: Number.isFinite(physics.force) && physics.force >= 0 ? physics.force : DEFAULT_WEB_PHYSICS.force,
  }
}

/**
 * 过阻尼弹簧单轴速度步进（移植自原版 `dsh-pet/src/shared/physics/spring.ts`）：
 * 调用方随后 `x += v * dt`，形成丝滑有分量的跟手拖曳手感。
 */
export function springStep(
  velocity: number,
  current: number,
  target: number,
  dt: number,
  power = 1,
): number {
  const safePower = Number.isFinite(power) && power > 0 ? power : 1
  return velocity + ((target - current) * SPRING_K - velocity * SPRING_C) * safePower * dt
}

/** 软钳速：单调递增且渐近不超过 `MAX_THROW_SPEED`。 */
export function softClampSpeed(speed: number): number {
  if (speed <= 0) return 0
  return MAX_THROW_SPEED * (1 - Math.exp(-speed / MAX_THROW_SPEED))
}

/** 剔除保留窗口外的旧拖拽轨迹采样。 */
export function trimDragTrail(trail: readonly WebDragSample[], now: number): WebDragSample[] {
  const cutoff = now - TRAIL_KEEP_MS
  let index = 0
  for (const sample of trail) {
    if (!(sample.t < cutoff)) break
    index += 1
  }
  return index === 0 ? [...trail] : trail.slice(index)
}

/** 弹弓拉距换算力度倍率。 */
export function slingshotPower(dist: number, size: number): number {
  const ref = size > 0 ? size * SLINGSHOT_REF_RATIO : 0
  if (!(ref > 0) || !(dist > 0) || !Number.isFinite(dist)) return 0
  return dist / ref
}

/** 弹弓拉向量（起点→松手点）换算反向发射角（度）。 */
export function pullAngle(pullX: number, pullY: number): number {
  return (Math.atan2(pullY, -pullX) * 180) / Math.PI
}

/** 弹弓发射初速（px/s）。 */
export function slingshotVelocity(angleDeg: number, power: number, throwPower = 1): { vx: number; vy: number } {
  const speed = THROW_SPEED_ANCHOR * Math.max(0, power) * Math.max(0, throwPower)
  if (speed === 0) return { vx: 0, vy: 0 }
  const rad = (angleDeg * Math.PI) / 180
  return { vx: Math.cos(rad) * speed, vy: -Math.sin(rad) * speed }
}

/** 由拖拽轨迹估算松手抛掷初速；低于死区或停顿过久返回 `null`（温柔放下）。 */
export function estimateReleaseVelocity(
  trail: readonly WebDragSample[],
  now: number,
  physics: WebPhysicsParams,
): { vx: number; vy: number } | null {
  const last = trail[trail.length - 1]
  if (last === undefined || now - last.t > RELEASE_STALE_MS) return null
  const win = trail.filter(sample => now - sample.t <= RELEASE_WINDOW_MS)
  const first = win[0]
  const latest = win[win.length - 1]
  if (first === undefined || latest === undefined || win.length < 2) return null
  const spanMs = latest.t - first.t
  if (spanMs < MIN_SPAN_MS) return null
  const baseVx = ((latest.x - first.x) / spanMs) * 1000
  const baseVy = ((latest.y - first.y) / spanMs) * 1000
  const baseSpeed = Math.hypot(baseVx, baseVy)
  if (baseSpeed < 1e-6) return null

  const segSpeeds: { speed: number; tEnd: number }[] = []
  let px = first.x
  let py = first.y
  let pt = first.t
  for (let i = 1; i < win.length; i += 1) {
    const sample = win[i]
    if (sample === undefined) continue
    const dt = sample.t - pt
    if (dt >= SEG_MIN_DT_MS) {
      segSpeeds.push({ speed: (Math.hypot(sample.x - px, sample.y - py) / dt) * 1000, tEnd: sample.t })
      px = sample.x
      py = sample.y
      pt = sample.t
    }
  }
  const peakSpeed = segSpeeds.length > 0 ? Math.max(...segSpeeds.map(item => item.speed)) : baseSpeed
  let accel = 0
  const firstSeg = segSpeeds[0]
  const lastSeg = segSpeeds[segSpeeds.length - 1]
  if (segSpeeds.length >= 2 && firstSeg !== undefined && lastSeg !== undefined) {
    accel = (lastSeg.speed - firstSeg.speed) / Math.max((lastSeg.tEnd - firstSeg.tEnd) / 1000, MIN_SPAN_MS / 1000)
  }
  const speedBeforeClamp =
    ((1 - PEAK_WEIGHT) * baseSpeed + PEAK_WEIGHT * peakSpeed)
    * (1 + Math.min(Math.max(accel, 0) / ACCEL_REF, 1) * ACCEL_GAIN_MAX)
  const speed = softClampSpeed(speedBeforeClamp) * physics.throwPower
  if (speed < DEAD_ZONE_SPEED) return null
  return { vx: (baseVx / baseSpeed) * speed, vy: (baseVy / baseSpeed) * speed }
}

function resolveContact(
  speed: { readonly vx: number; readonly vy: number },
  edge: WebContactEdge,
  physics: WebPhysicsParams,
  dt: number,
): { readonly vx: number; readonly vy: number } {
  const { nx, ny } = CONTACT_NORMALS[edge]
  const tx = -ny
  const ty = nx
  const vn = speed.vx * nx + speed.vy * ny
  const vt = speed.vx * tx + speed.vy * ty
  const normalSpeed = Math.abs(vn) < REST_NORMAL ? 0 : Math.abs(vn) * physics.restitution
  const tangentSpeed = vt * Math.max(0, 1 - physics.groundFriction * dt)
  return {
    vx: normalSpeed * nx + tangentSpeed * tx,
    vy: normalSpeed * ny + tangentSpeed * ty,
  }
}

function isRestingOnContacts(
  edges: readonly WebContactEdge[],
  speed: { readonly vx: number; readonly vy: number },
): boolean {
  if (edges.length === 0) return false
  return edges.every((edge) => {
    const { nx, ny } = CONTACT_NORMALS[edge]
    const normal = Math.abs(speed.vx * nx + speed.vy * ny)
    const tangent = Math.abs(speed.vx * -ny + speed.vy * nx)
    return normal < REST_NORMAL_EPS && tangent < REST_TANGENT
  })
}

/** 按单步最大位移拆分子步数，防高速穿墙。 */
export function throwSubsteps(vx: number, vy: number, dt: number): number {
  const disp = Math.hypot(vx, vy) * Math.min(Math.max(dt, 0), MAX_STEP_DT)
  if (!(disp > SUBSTEP_PX)) return 1
  return Math.min(SUBSTEP_MAX, Math.ceil(disp / SUBSTEP_PX))
}

/** 视口单步重力与四边碰撞反弹积分。 */
export function throwStep(
  state: WebThrowState,
  dtRaw: number,
  bounds: WebThrowBounds,
  physics: WebPhysicsParams,
): WebThrowStepResult {
  const dt = Math.min(Math.max(dtRaw, 0), MAX_STEP_DT)
  let { x, y, vx, vy } = state
  vy += physics.gravity * dt
  x += vx * dt
  y += vy * dt
  let bounced = false
  let hit: WebThrowHit | null = null
  const contacts: WebContactEdge[] = []
  const record = (edge: WebContactEdge, speed: number): void => {
    contacts.push(edge)
    if (hit === null || speed > hit.speed) hit = { edge, speed }
  }
  if (x < bounds.minX) {
    record('left', Math.abs(vx))
    x = bounds.minX
    const out = resolveContact({ vx, vy }, 'left', physics, dt)
    vx = out.vx
    vy = out.vy
    bounced = true
  } else if (x > bounds.maxX) {
    record('right', Math.abs(vx))
    x = bounds.maxX
    const out = resolveContact({ vx, vy }, 'right', physics, dt)
    vx = out.vx
    vy = out.vy
    bounced = true
  }
  if (y < bounds.minY) {
    if (physics.ceilingBounce) {
      record('ceiling', Math.abs(vy))
      y = bounds.minY
      const out = resolveContact({ vx, vy }, 'ceiling', physics, dt)
      vx = out.vx
      vy = out.vy
      bounced = true
    }
  } else if (y >= bounds.maxY) {
    record('floor', Math.abs(vy))
    y = bounds.maxY
    const out = resolveContact({ vx, vy }, 'floor', physics, dt)
    vx = out.vx
    vy = out.vy
    bounced = true
  }
  return { x, y, vx, vy, bounced, atRest: isRestingOnContacts(contacts, { vx, vy }), hit, contacts }
}

/** 撞击速度映射为挤压幅度（落在 `[SQ_MAX_SQUASH, 0.8]`）。 */
export function landingSquash(impactSpeed: number): number {
  const t = Math.min(Math.max((Math.abs(impactSpeed) - SQ_SOFT_SPEED) / (SQ_HARD_SPEED - SQ_SOFT_SPEED), 0), 1)
  return Math.min(0.8, 1 - t * (1 - SQ_MAX_SQUASH))
}

/** Q 弹挤压回弹曲线（`u ∈ [0, 1]`）。 */
export function squashScale(u: number, squash: number = SQ_SQUASH): number {
  if (u < 0.45) {
    const p = u / 0.45
    return 1 - (1 - squash) * p * p
  }
  const p = (u - 0.45) / 0.55
  const c1 = 1.70158
  const c3 = c1 + 1
  const f = 1 + c3 * Math.pow(p - 1, 3) + c1 * Math.pow(p - 1, 2)
  return Math.min(1.12, squash + (1 - squash) * Math.max(f, 0))
}

/** 空中接住飞行宠物时的得分换算（速度越快、体型越小分越高，至少 1 分）。 */
export function clickScore(speed: number, size: number): number {
  if (speed <= 0 || size <= 0) return 0
  return Math.max(1, Math.round((speed / SCORE_SPEED_PER_POINT) * (PET_REF_WIDTH / size)))
}

/** 计算网页视口内的抛掷碰撞活动边界（自动抵消根容器内气泡/底栏偏移，确保宠物躯体紧贴四边反弹）。 */
export function computeWebThrowBounds(
  stageWidth: number,
  stageHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  compactMobile = false,
  stageOffsetLeft = 0,
  stageOffsetTop = 0,
): WebThrowBounds {
  const marginX = 8
  const marginTop = 8
  const bottomClearance = compactMobile ? 76 : 48
  const minX = marginX - stageOffsetLeft
  const minY = marginTop - stageOffsetTop
  const maxX = Math.max(minX, viewportWidth - stageWidth - marginX - stageOffsetLeft)
  const maxY = Math.max(minY, viewportHeight - stageHeight - bottomClearance - stageOffsetTop)
  return { minX, minY, maxX, maxY }
}

/** 规划网页端桌宠一次水平走位的目标坐标；若面向边已贴墙则自动折返。 */
export function planWebWalkTarget(input: {
  readonly currentX: number
  readonly facing: 'left' | 'right'
  readonly stageWidth: number
  readonly viewportWidth: number
  readonly movement: PetMovement
  readonly minX?: number
  readonly maxX?: number
  readonly random?: () => number
}): { readonly targetX: number; readonly direction: 'left' | 'right' } | null {
  const margin = Math.max(12, Math.min(48, Math.round(input.movement.margin * (input.stageWidth / PET_REF_WIDTH))))
  const minX = Math.max(margin, input.minX ?? margin)
  const maxX = Math.min(input.viewportWidth - input.stageWidth - margin, input.maxX ?? (input.viewportWidth - input.stageWidth - margin))
  if (maxX - minX < 36) return null
  const scale = Math.max(0.38, input.stageWidth / PET_REF_WIDTH)
  const minDist = Math.max(48, input.movement.minDist * scale)
  const maxDist = Math.max(minDist + 24, input.movement.maxDist * scale)
  const rng = input.random ?? Math.random
  const desiredDist = minDist + rng() * (maxDist - minDist)
  const tryDirection = (dir: 'left' | 'right'): { readonly targetX: number; readonly direction: 'left' | 'right' } | null => {
    const sign = dir === 'right' ? 1 : -1
    const raw = input.currentX + sign * desiredDist
    const clamped = Math.max(minX, Math.min(maxX, Math.round(raw)))
    if (Math.abs(clamped - input.currentX) < 32) return null
    return { targetX: clamped, direction: dir }
  }
  return tryDirection(input.facing) ?? tryDirection(input.facing === 'right' ? 'left' : 'right')
}
