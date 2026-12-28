/**
 * 跨异 DPI 拖拽防跳变滤波与探头贴边外缘平滑放行裁剪。
 */
import {
  clampBoxToSpace,
  screenOfBox,
  throwStepRegion,
  throwSubsteps,
  type ThrowHit,
  type ThrowSpace,
  type ThrowState,
} from './throw.ts'
import type { PhysicsParams } from './types.ts'

export const MAX_DPI_SAFE_MOVEMENT_PX = 160
export const MAX_CLAMPED_SPIKE_STEP_PX = 80
export const MULTI_SCREEN_TELEPORT_PX = 480
export const MULTI_SCREEN_TELEPORT_WINDOW_MS = 50

export interface DragPointerGuardState {
  readonly lastScreenX: number
  readonly lastScreenY: number
  readonly lastMoveAt: number
  readonly lastDpr: number
}

export interface DragPointerSampleInput {
  readonly screenX: number
  readonly screenY: number
  readonly movementX?: number
  readonly movementY?: number
  readonly devicePixelRatio: number
  readonly now: number
  readonly dragging: boolean
  readonly displayCount: number
}

export interface DragPointerStepResult {
  readonly stepX: number
  readonly stepY: number
  readonly isDpiSpike: boolean
  readonly curDpr: number
}

/** 过滤异 DPI 屏切换或 Chromium 跨屏瞬移产生的虚假 screenX/Y 尖峰。 */
export function filterDragPointerStep(
  prev: DragPointerGuardState,
  input: DragPointerSampleInput,
): DragPointerStepResult {
  const rawStepX = input.screenX - prev.lastScreenX
  const rawStepY = input.screenY - prev.lastScreenY
  const rawStepDist = Math.hypot(rawStepX, rawStepY)
  const stepDtMs = Math.max(0, input.now - prev.lastMoveAt)
  const curDpr = Number.isFinite(input.devicePixelRatio) && input.devicePixelRatio > 0 ? input.devicePixelRatio : 1
  const dprChanged = Math.abs(curDpr - prev.lastDpr) > 0.01
  const mx = input.movementX
  const my = input.movementY
  const hasMovement = typeof mx === 'number' && typeof my === 'number'
    && Number.isFinite(mx) && Number.isFinite(my)
    && (mx !== 0 || my !== 0)
  const moveDist = hasMovement ? Math.hypot(mx, my) : 0
  const movementDiverged = hasMovement && rawStepDist > 120 && rawStepDist > Math.max(80, moveDist * 4)
  const multiScreenTeleport = input.dragging && input.displayCount > 1
    && stepDtMs <= MULTI_SCREEN_TELEPORT_WINDOW_MS && rawStepDist > MULTI_SCREEN_TELEPORT_PX
  const isDpiSpike = dprChanged || movementDiverged || multiScreenTeleport

  if (!isDpiSpike) {
    return { stepX: rawStepX, stepY: rawStepY, isDpiSpike: false, curDpr }
  }
  if (!hasMovement || moveDist > MAX_DPI_SAFE_MOVEMENT_PX) {
    return { stepX: 0, stepY: 0, isDpiSpike: true, curDpr }
  }
  const scale = curDpr > 1 ? 1 / curDpr : 1
  let stepX = mx * scale
  let stepY = my * scale
  const scaledDist = Math.hypot(stepX, stepY)
  if (scaledDist > MAX_CLAMPED_SPIKE_STEP_PX) {
    const ratio = MAX_CLAMPED_SPIKE_STEP_PX / scaledDist
    stepX *= ratio
    stepY *= ratio
  }
  return { stepX, stepY, isDpiSpike: true, curDpr }
}

/**
 * 探头（PEEKING）起拖外缘放行边界：桌宠初始合法位于工作区外侧时，允许向工作区内平滑拉出，
 * 同时阻止继续往屏外拖出；一旦拉入常规工作区则失效并交回标准多屏工作区裁剪。
 */
export interface PeekDragAllowance {
  readonly side: 'left' | 'right'
  readonly outerX: number
}

export function createPeekDragAllowance(
  space: ThrowSpace,
  startBoxX: number,
  startBoxY: number,
  lockScreen: number,
): PeekDragAllowance | undefined {
  if (space.areas.length === 0) return undefined
  const clamped = clampBoxToSpace(space, startBoxX, startBoxY, lockScreen)
  if (startBoxX < clamped.x - 0.5) return { side: 'left', outerX: startBoxX }
  if (startBoxX > clamped.x + 0.5) return { side: 'right', outerX: startBoxX }
  return undefined
}

export function clampDragBoxWithPeek(
  space: ThrowSpace,
  boxX: number,
  boxY: number,
  lockScreen: number,
  peek: PeekDragAllowance | undefined,
): { x: number; y: number; enteredWorkArea: boolean } {
  const clamped = clampBoxToSpace(space, boxX, boxY, lockScreen)
  if (peek === undefined) return { x: clamped.x, y: clamped.y, enteredWorkArea: true }
  if (peek.side === 'left') {
    if (boxX >= clamped.x) return { x: clamped.x, y: clamped.y, enteredWorkArea: true }
    return { x: Math.max(peek.outerX, boxX), y: clamped.y, enteredWorkArea: false }
  }
  if (boxX <= clamped.x) return { x: clamped.x, y: clamped.y, enteredWorkArea: true }
  return { x: Math.min(peek.outerX, boxX), y: clamped.y, enteredWorkArea: false }
}

export function resolveDragLockScreen(
  space: ThrowSpace,
  startBoxX: number,
  startBoxY: number,
  lockEnabled: boolean,
  currentLock: number | undefined,
): number {
  if (!lockEnabled) return -1
  if (currentLock !== undefined && currentLock >= 0 && currentLock < space.areas.length) return currentLock
  return screenOfBox(space, startBoxX, startBoxY)
}

export interface FlightStepSummary {
  readonly x: number
  readonly y: number
  readonly vx: number
  readonly vy: number
  readonly screen: number
  readonly anyBounced: boolean
  readonly strongestHit: ThrowHit | null
  readonly floorImpactSpeed: number
  readonly grounded: boolean
  readonly atRest: boolean
}

export function integrateFlightSubsteps(
  state: ThrowState,
  dt: number,
  space: ThrowSpace,
  physics: PhysicsParams,
  lockScreen: number,
): FlightStepSummary {
  const substeps = throwSubsteps(state.vx, state.vy, dt)
  const stepDt = dt / substeps
  let anyBounced = false
  let strongestHit: ThrowHit | null = null
  let floorImpactSpeed = 0
  let prevVy = state.vy
  let result = throwStepRegion(state, stepDt, space, physics, lockScreen)
  for (let index = 0; index < substeps; index++) {
    if (index > 0) {
      if (result.atRest) break
      prevVy = result.vy
      result = throwStepRegion(result, stepDt, space, physics, lockScreen)
    }
    if (!result.bounced) continue
    anyBounced = true
    const stepHit = result.hit
    if (stepHit !== null && (strongestHit === null || stepHit.speed > strongestHit.speed)) strongestHit = stepHit
    if (result.contacts.includes('floor')) {
      floorImpactSpeed = Math.max(floorImpactSpeed, Math.abs(prevVy), stepHit?.edge === 'floor' ? stepHit.speed : 0)
    }
  }
  const screenBounds = space.bounds[result.screen] ?? space.bounds[0]
  const grounded = screenBounds !== undefined && result.y >= screenBounds.maxY - 1
  return {
    x: result.x,
    y: result.y,
    vx: result.vx,
    vy: result.vy,
    screen: result.screen,
    anyBounced,
    strongestHit,
    floorImpactSpeed,
    grounded,
    atRest: result.atRest,
  }
}
