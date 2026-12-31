/**
 * 跨异 DPI 拖拽防跳变滤波与探头贴边外缘平滑放行裁剪。
 */
import { trimTrail } from './release.ts'
import {
  clampBoxToSpace,
  screenOfBox,
  throwStepRegion,
  throwSubsteps,
  type DragSample,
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

export interface DipAnchorReconcileInput {
  readonly dipX: number
  readonly dipY: number
  readonly anchorDipX: number
  readonly anchorDipY: number
  readonly startScreenX: number
  readonly startScreenY: number
  readonly currentPointerX: number
  readonly currentPointerY: number
}

/** Reconcile cumulative drag pointer coordinates against Electron DIP cursor samples across mixed-DPI monitors. */
export function computeDipPointerCorrection(input: DipAnchorReconcileInput): {
  readonly dipDx: number
  readonly dipDy: number
  readonly pointerX: number
  readonly pointerY: number
  readonly correctionDist: number
} {
  const dipDx = input.dipX - input.anchorDipX
  const dipDy = input.dipY - input.anchorDipY
  const pointerX = input.startScreenX + dipDx
  const pointerY = input.startScreenY + dipDy
  return {
    dipDx,
    dipDy,
    pointerX,
    pointerY,
    correctionDist: Math.hypot(pointerX - input.currentPointerX, pointerY - input.currentPointerY),
  }
}

/** Minimum interval (ms) between coalesced main-process DIP cursor polls during normal drags. */
export const DIP_CURSOR_POLL_MS = 32

/** Build a validated DIP cursor-point reader from the pet preload bridge, logging rejected reads. */
export function createCursorScreenPointReader(
  api: object,
): ((generation: number) => Promise<{ x: number; y: number } | undefined>) | undefined {
  if (typeof Reflect.get(api, 'getCursorScreenPoint') !== 'function') return undefined
  return (generation: number): Promise<{ x: number; y: number } | undefined> => {
    const candidate: unknown = Reflect.get(api, 'getCursorScreenPoint')
    if (typeof candidate !== 'function') return Promise.resolve(undefined)
    return Promise.resolve<unknown>(Reflect.apply(candidate, api, [generation])).then((point) => {
      if (typeof point !== 'object' || point === null) return undefined
      const x: unknown = Reflect.get(point, 'x')
      const y: unknown = Reflect.get(point, 'y')
      return typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)
        ? { x, y }
        : undefined
    }).catch((error: unknown) => {
      console.warn('pet: cursor screen point read failed', error instanceof Error ? error.name : typeof error)
      return undefined
    })
  }
}

export interface DipDragMotionLike {
  readonly dragging: boolean
  readonly startScreenX: number
  readonly startScreenY: number
  readonly startWindowX: number
  readonly startWindowY: number
  pointerX: number
  pointerY: number
  targetX: number
  targetY: number
  last: number
  trail: DragSample[]
}

export interface DipDragSyncController<TShape extends object, TMotion extends DipDragMotionLike> {
  begin(shape: TShape, motion: TMotion, generation: number): void
  reset(): void
  markDpiSpike(motion: TMotion): void
  poll(shape: TShape, motion: TMotion, force: boolean): void
}

interface ActiveDipDragSync<TShape extends object, TMotion extends DipDragMotionLike> {
  readonly shape: TShape
  readonly motion: TMotion
  readonly generation: number
  anchorDip?: { x: number; y: number }
  inFlight: boolean
  lastPollAt: number
  pendingSpike: boolean
  spikedBeforeAnchor: boolean
}

/** Coalesced controller reconciling active drag coordinates with main-process DIP cursor samples. */
export function createDipDragSyncController<TShape extends object, TMotion extends DipDragMotionLike>(options: {
  readonly getCursorScreenPoint?: ((generation: number) => Promise<{ x: number; y: number } | undefined>) | undefined
  readonly isActive: (shape: TShape, motion: TMotion) => boolean
  readonly onCorrected: (shape: TShape, motion: TMotion, sampleNow: number) => void
}): DipDragSyncController<TShape, TMotion> {
  const { getCursorScreenPoint, isActive, onCorrected } = options
  let active: ActiveDipDragSync<TShape, TMotion> | undefined

  const poll = (shape: TShape, motion: TMotion, force: boolean): void => {
    if (getCursorScreenPoint === undefined) return
    const sync = active
    if (sync === undefined || sync.shape !== shape || sync.motion !== motion || !isActive(shape, motion)) return
    if (sync.inFlight) {
      if (force) sync.pendingSpike = true
      return
    }
    const now = performance.now()
    if (!force && now - sync.lastPollAt < DIP_CURSOR_POLL_MS) return
    sync.inFlight = true
    sync.lastPollAt = now
    void getCursorScreenPoint(sync.generation).then((point) => {
      if (active !== sync || sync.motion !== motion || !isActive(shape, motion)) return
      sync.inFlight = false
      if (point !== undefined && Number.isFinite(point.x) && Number.isFinite(point.y)) {
        if (sync.anchorDip === undefined) {
          sync.anchorDip = {
            x: point.x - (sync.spikedBeforeAnchor ? 0 : motion.pointerX - motion.startScreenX),
            y: point.y - (sync.spikedBeforeAnchor ? 0 : motion.pointerY - motion.startScreenY),
          }
        } else {
          const corrected = computeDipPointerCorrection({
            dipX: point.x, dipY: point.y,
            anchorDipX: sync.anchorDip.x, anchorDipY: sync.anchorDip.y,
            startScreenX: motion.startScreenX, startScreenY: motion.startScreenY,
            currentPointerX: motion.pointerX, currentPointerY: motion.pointerY,
          })
          if (corrected.correctionDist >= 1) {
            motion.pointerX = corrected.pointerX
            motion.pointerY = corrected.pointerY
            if (motion.dragging) {
              motion.targetX = motion.startWindowX + corrected.dipDx
              motion.targetY = motion.startWindowY + corrected.dipDy
              const sampleNow = performance.now()
              if (corrected.correctionDist > 40) {
                motion.trail = [{ t: sampleNow, x: motion.pointerX, y: motion.pointerY }]
              } else {
                motion.trail.push({ t: sampleNow, x: motion.pointerX, y: motion.pointerY })
                motion.trail = trimTrail(motion.trail, sampleNow)
              }
              onCorrected(shape, motion, sampleNow)
            }
          }
        }
      }
      if (sync.pendingSpike) {
        sync.pendingSpike = false
        poll(shape, motion, true)
      }
    }, () => {
      if (active !== sync) return
      sync.inFlight = false
      sync.pendingSpike = false
    })
  }

  return {
    begin: (shape, motion, generation) => {
      active = getCursorScreenPoint === undefined
        ? undefined
        : { shape, motion, generation, inFlight: false, lastPollAt: 0, pendingSpike: false, spikedBeforeAnchor: false }
    },
    reset: () => { active = undefined },
    markDpiSpike: (motion) => {
      if (active?.motion === motion && active.anchorDip === undefined) active.spikedBeforeAnchor = true
    },
    poll,
  }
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
