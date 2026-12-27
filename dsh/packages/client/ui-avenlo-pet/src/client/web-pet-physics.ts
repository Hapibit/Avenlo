/**
 * 网页端桌宠运动与抛掷物理引擎（移植自桌面端 `apps/desktop/src/client/pet-motion/`）。
 * 纯函数实现：甩抛初速估算、双击弹弓拉射、重力与子步积分、四边碰撞反弹/切向摩擦、
 * Q 弹落地挤压曲线以及视口内自主走位规划。
 */
import type { PetMovement, PetPhysics } from '@deepseek-ai/dsh-avenlo-pet/types'

/** 指针移动超过该阈值（px）后进入拖拽态。 */
export const DRAG_THRESHOLD = 5
/** 双击第二下按住进入弹弓模式的最大按下间隔（ms）。 */
export const SLINGSHOT_DOUBLE_MS = 300
const DRAG_FOLLOW_BASE_RATE = 24
const DRAG_FOLLOW_FORCE_RATE = 48
const PET_REF_WIDTH = 462
const TRAIL_KEEP_MS = 200
const RELEASE_WINDOW_MS = 150
const RELEASE_STALE_MS = 90
const MIN_SPAN_MS = 20
const SEG_MIN_DT_MS = 8
/** 低于此速度视为温柔放下而非抛掷（px/s）。 */
export const DEAD_ZONE_SPEED = 500
const MAX_THROW_SPEED = 3600
const PEAK_WEIGHT = 0.35
const ACCEL_REF = 8000
const ACCEL_GAIN_MAX = 0.6
/** 单帧积分最大 dt（s）。 */
export const MAX_STEP_DT = 0.05
/** 碰边默认挤压比例。 */
export const SQ_SQUASH = 0.55
/** 挤压回弹动画时长（ms）。 */
export const SQ_DURATION_MS = 220
const SQ_SOFT_SPEED = 300
const SQ_HARD_SPEED = 1500
const SQ_MAX_SQUASH = 0.55
const THROW_SPEED_ANCHOR = 1200
const SLINGSHOT_REF_RATIO = 0.6
const SUBSTEP_PX = 8
const SUBSTEP_MAX = 64
const REST_NORMAL = 40
const REST_TANGENT = 15
const REST_NORMAL_EPS = 1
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

/**
 * 将 `PetPhysics` 映射为抛掷物理参数。
 * @param physics - 宠物配置中的原始物理参数。
 * @returns 归一化且带边界兜底的抛掷物理参数。
 */
export function toWebPhysicsParams(physics: PetPhysics = DEFAULT_WEB_PHYSICS): WebPhysicsParams {
  return {
    gravity: Number.isFinite(physics.gravity) && physics.gravity >= 0 ? physics.gravity : DEFAULT_WEB_PHYSICS.gravity,
    restitution: Number.isFinite(physics.elasticity) ? Math.max(0, Math.min(0.98, physics.elasticity)) : DEFAULT_WEB_PHYSICS.elasticity,
    groundFriction: Number.isFinite(physics.friction) && physics.friction >= 0 ? physics.friction : DEFAULT_WEB_PHYSICS.friction,
    ceilingBounce:  physics.topBounce,
    throwPower: Number.isFinite(physics.force) && physics.force >= 0 ? physics.force : DEFAULT_WEB_PHYSICS.force,
  }
}

/**
 * 无条件稳定的指数阻尼单轴拖拽跟随步进（对齐桌面端 `pet-motion-runner` 的 `-Math.expm1(...)` 解析衰减）：
 * 调用方随后 `x += v * dt`，保证任意 `power ∈ [0, 100]` 与 `dt` 下单调逼近目标，绝不震荡发散、不反向回退、不过冲飞屏。
 * @param _velocity - 保留签名兼容的历史轴向速度参数（解析指数阻尼不依赖前帧惯性）。
 * @param current - 当前轴向坐标（px）。
 * @param target - 目标轴向坐标（px）。
 * @param dt - 帧时间步长（s）。
 * @param power - 力度倍率（默认 1）。
 * @returns 等效步进速度（px/s）。
 */
export function springStep(
  _velocity: number,
  current: number,
  target: number,
  dt: number,
  power = 1,
): number {
  if (!Number.isFinite(current) || !Number.isFinite(target) || !Number.isFinite(dt) || dt <= 0) {
    return 0
  }
  const safePower = Number.isFinite(power) && power >= 0 ? power : 1
  const follow = -Math.expm1(-(DRAG_FOLLOW_BASE_RATE + DRAG_FOLLOW_FORCE_RATE * safePower) * dt)
  return ((target - current) * follow) / dt
}

function softClampSpeed(speed: number): number {
  if (speed <= 0) return 0
  return MAX_THROW_SPEED * (1 - Math.exp(-speed / MAX_THROW_SPEED))
}

/**
 * 剔除保留窗口外的旧拖拽轨迹采样。
 * @param trail - 按时间升序排列的指针轨迹采样数组。
 * @param now - 当前时间戳（ms）。
 * @returns 保留时间窗内的轨迹采样数组。
 */
export function trimDragTrail(trail: readonly WebDragSample[], now: number): WebDragSample[] {
  const cutoff = now - TRAIL_KEEP_MS
  let index = 0
  for (const sample of trail) {
    if (!(sample.t < cutoff)) break
    index += 1
  }
  return index === 0 ? [...trail] : trail.slice(index)
}

/**
 * 弹弓拉距换算力度倍率。
 * @param dist - 指针拉离锚点的距离（px）。
 * @param size - 宠物舞台宽度（px）。
 * @returns 相对标准拉距的力度倍率。
 */
export function slingshotPower(dist: number, size: number): number {
  const ref = size > 0 ? size * SLINGSHOT_REF_RATIO : 0
  if (!(ref > 0) || !(dist > 0) || !Number.isFinite(dist)) return 0
  return dist / ref
}

/**
 * 弹弓拉向量（起点→松手点）换算反向发射角（度）。
 * @param pullX - 拉动水平分量（px）。
 * @param pullY - 拉动垂直分量（px）。
 * @returns 反向弹射发射角（度）。
 */
export function pullAngle(pullX: number, pullY: number): number {
  return (Math.atan2(pullY, -pullX) * 180) / Math.PI
}

/**
 * 弹弓发射初速（px/s）。
 * @param angleDeg - 发射角（度）。
 * @param power - 弹弓拉距倍率。
 * @param throwPower - 用户配置的抛掷力度倍率。
 * @returns 初速度二维向量（px/s）。
 */
export function slingshotVelocity(angleDeg: number, power: number, throwPower = 1): { vx: number; vy: number } {
  const speed = THROW_SPEED_ANCHOR * Math.max(0, power) * Math.max(0, throwPower)
  if (speed === 0) return { vx: 0, vy: 0 }
  const rad = (angleDeg * Math.PI) / 180
  return { vx: Math.cos(rad) * speed, vy: -Math.sin(rad) * speed }
}

/**
 * 由拖拽轨迹估算松手抛掷初速；低于死区或停顿过久返回 `null`（温柔放下）。
 * @param trail - 指针拖拽轨迹采样列表。
 * @param now - 松手时刻时间戳（ms）。
 * @param physics - 归一化后的抛掷物理参数。
 * @returns 初速度向量（px/s），或低于死区时返回 `null`。
 */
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
  if (baseSpeed < DEAD_ZONE_SPEED * 0.55) return null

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
  if (lastSeg !== undefined && lastSeg.speed < DEAD_ZONE_SPEED * 0.5) return null
  if (segSpeeds.length >= 2 && firstSeg !== undefined && lastSeg !== undefined) {
    accel = (lastSeg.speed - firstSeg.speed) / Math.max((lastSeg.tEnd - firstSeg.tEnd) / 1000, MIN_SPAN_MS / 1000)
  }
  const speedBeforeClamp =
    ((1 - PEAK_WEIGHT) * baseSpeed + PEAK_WEIGHT * peakSpeed)
    * (1 + Math.min(Math.max(accel, 0) / ACCEL_REF, 1) * ACCEL_GAIN_MAX)
  if (speedBeforeClamp < DEAD_ZONE_SPEED) return null
  const speed = softClampSpeed(speedBeforeClamp * physics.throwPower)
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
  gravity: number,
): boolean {
  if (edges.length === 0) return false
  if (gravity > 0 && !edges.includes('floor')) return false
  return edges.every((edge) => {
    const { nx, ny } = CONTACT_NORMALS[edge]
    const normal = Math.abs(speed.vx * nx + speed.vy * ny)
    const tangent = Math.abs(speed.vx * -ny + speed.vy * nx)
    return normal < REST_NORMAL_EPS && tangent < REST_TANGENT
  })
}

/**
 * 按单步最大位移拆分子步数，防高速穿墙。
 * @param vx - 当前水平速度（px/s）。
 * @param vy - 当前垂直速度（px/s）。
 * @param dt - 帧时间步长（s）。
 * @returns 拆分后的子步数量。
 */
export function throwSubsteps(vx: number, vy: number, dt: number): number {
  const disp = Math.hypot(vx, vy) * Math.min(Math.max(dt, 0), MAX_STEP_DT)
  if (!(disp > SUBSTEP_PX)) return 1
  return Math.min(SUBSTEP_MAX, Math.ceil(disp / SUBSTEP_PX))
}

/**
 * 视口单步重力与四边碰撞反弹积分。
 * @param state - 当前位置与速度状态。
 * @param dtRaw - 原始帧时间步长（s）。
 * @param bounds - 允许活动的视口包围盒范围。
 * @param physics - 归一化物理参数。
 * @returns 本步推进后的位置、速度、碰撞面与静止判定。
 */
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
  return { x, y, vx, vy, bounced, atRest: isRestingOnContacts(contacts, { vx, vy }, physics.gravity), hit, contacts }
}

/**
 * 撞击速度映射为挤压幅度（落在 `[SQ_MAX_SQUASH, 0.8]`）。
 * @param impactSpeed - 法向撞击速度（px/s）。
 * @returns 目标挤压比例。
 */
export function landingSquash(impactSpeed: number): number {
  const t = Math.min(Math.max((Math.abs(impactSpeed) - SQ_SOFT_SPEED) / (SQ_HARD_SPEED - SQ_SOFT_SPEED), 0), 1)
  return Math.min(0.8, 1 - t * (1 - SQ_MAX_SQUASH))
}

/**
 * Q 弹挤压回弹曲线（`u ∈ [0, 1]`）。
 * @param u - 归一化动画进度 `[0, 1]`。
 * @param squash - 最深挤压缩放比例。
 * @returns 当前进度对应的轴向缩放系数。
 */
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

/**
 * 空中接住飞行宠物时的得分换算（速度越快、体型越小分越高，至少 1 分）。
 * @param speed - 接住瞬间宠物的飞行速率（px/s）。
 * @param size - 宠物舞台宽度（px）。
 * @returns 此次接住获得的得分。
 */
export function clickScore(speed: number, size: number): number {
  if (speed <= 0 || size <= 0) return 0
  return Math.max(1, Math.round((speed / SCORE_SPEED_PER_POINT) * (PET_REF_WIDTH / size)))
}

/**
 * 计算网页视口内的抛掷碰撞活动边界（自动抵消根容器内气泡/底栏偏移，确保宠物躯体紧贴四边反弹）。
 * @param stageWidth - 宠物舞台宽度（px）。
 * @param stageHeight - 宠物舞台高度（px）。
 * @param viewportWidth - 浏览器视口宽度（px）。
 * @param viewportHeight - 浏览器视口高度（px）。
 * @param compactMobile - 是否处于紧凑移动端视口。
 * @param stageOffsetLeft - 舞台相对根容器的左边距偏移（px）。
 * @param stageOffsetTop - 舞台相对根容器的上边距偏移（px）。
 * @param minLeftPx - 左侧最小安全坐标（如展开左侧栏避让宽度，px）。
 * @param rootWidth - 根容器实测宽度（含底栏，px）。
 * @returns 视口抛掷包围盒范围。
 */
export function computeWebThrowBounds(
  stageWidth: number,
  stageHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  compactMobile = false,
  stageOffsetLeft = 0,
  stageOffsetTop = 0,
  minLeftPx?: number,
  rootWidth?: number,
): WebThrowBounds {
  const marginX = 12
  const marginTop = 12
  const bottomClearance = compactMobile ? 104 : 48
  const safeStageW = Number.isFinite(stageWidth) && stageWidth > 0 ? stageWidth : 0
  const safeStageH = Number.isFinite(stageHeight) && stageHeight > 0 ? stageHeight : 0
  const safeOffsetLeft = Number.isFinite(stageOffsetLeft) && stageOffsetLeft > 0 ? stageOffsetLeft : 0
  const safeOffsetTop = Number.isFinite(stageOffsetTop) && stageOffsetTop > 0 ? stageOffsetTop : 0
  const hasRootOrMinLeft = minLeftPx !== undefined || rootWidth !== undefined
  const safeMinLeft = minLeftPx !== undefined && Number.isFinite(minLeftPx) ? minLeftPx : marginX
  const safeRootW = rootWidth !== undefined && Number.isFinite(rootWidth) && rootWidth > 0 ? rootWidth : 0
  const effectiveW = Math.max(safeStageW, safeRootW)
  const minX = hasRootOrMinLeft
    ? Math.max(marginX, safeMinLeft)
    : marginX - safeOffsetLeft
  const minY = marginTop - safeOffsetTop
  const maxX = hasRootOrMinLeft
    ? Math.max(minX, viewportWidth - effectiveW - marginX)
    : Math.max(minX, viewportWidth - safeStageW - marginX - safeOffsetLeft)
  const maxY = Math.max(minY, viewportHeight - safeStageH - bottomClearance - safeOffsetTop)
  return { minX, minY, maxX, maxY }
}

/**
 * 规划网页端桌宠一次水平走位的目标坐标；若面向边已贴墙则自动折返。
 * @param input - 当前位置、朝向、舞台/视口尺寸及走位配置。
 * @returns 走位目标坐标与方向；空间不足时返回 `null`。
 */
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
