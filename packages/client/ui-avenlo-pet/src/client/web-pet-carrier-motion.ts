/** Stage squash/tilt/shake effects, physics throw flight, autonomous walking, idle loop, and pointer gaze. */
import type { PetMovement, PetSchedulerConfig } from '@deepseek-ai/dsh-avenlo-pet/types'
import { chooseDrag, chooseNext, modulateSchedulerConfig } from './schedule.ts'
import {
  applyVideoFacing,
  clearIdleLoop,
  DIZZY_BOUNCE_CLIP_NAMES,
  DIZZY_BOUNCE_LINES,
  findPreferredClip,
  playBaseLoop,
  playClip,
  prefersReducedMotion,
  resetStageGaze,
  saveDraggedPosition,
  SHAKE_DURATION_MS,
  type PetSlot,
  type PetSlotState,
} from './web-pet-carrier-assets.ts'
import {
  getComposerAvoidanceRect,
  getHeroHeadlineRect,
  isCompactMobileViewport,
  type WebPetLayoutController,
} from './web-pet-carrier-layout.ts'
import { clampPointToBounds, measureLiveDragBounds } from './web-pet-drag-guard.ts'
import {
  computeWebThrowBounds,
  landingSquash,
  MAX_STEP_DT,
  planWebWalkTarget,
  SQ_DURATION_MS,
  SQ_SQUASH,
  squashScale,
  throwStep,
  throwSubsteps,
  toWebPhysicsParams,
  type WebContactEdge,
  type WebThrowHit,
} from './web-pet-physics.ts'

const controllerIdleListeners = new Set<(slot: PetSlotState) => void>()
const activeWalkCleanups = new WeakMap<PetSlotState, () => void>()

/**
 * Update a slot's active motion state and mirror it onto `data-pet-motion`.
 * @param slot Target pet slot state.
 * @param kind New motion mode.
 */
export function setMotionKind(slot: PetSlotState, kind: PetSlotState['motionKind']): void {
  const prevKind = slot.motionKind
  slot.motionKind = kind
  slot.root.dataset.petMotion = kind
  if (kind === 'idle' && prevKind !== 'idle' && controllerIdleListeners.size > 0) {
    queueMicrotask(() => {
      if (slot.dragging || slot.motionKind !== 'idle') return
      for (const listener of controllerIdleListeners) listener(slot)
    })
  }
}

/**
 * Cancel any scheduled motion `requestAnimationFrame` callback on a slot.
 * @param slot Target pet slot state.
 */
export function cancelMotionRaf(slot: PetSlotState): void {
  if (slot.motionRafId !== undefined && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(slot.motionRafId)
  }
  slot.motionRafId = undefined
}

/**
 * Clear inline drag/flight rotation tilt on a slot stage, optionally animating back to upright.
 * @param slot Target pet slot state.
 * @param animateSettle Whether to ease the tilt back to `0deg` via WAAPI.
 */
export function clearStageTilt(slot: PetSlotState, animateSettle = false): void {
  const prevTransform = slot.stage.style.transform
  slot.stage.style.transform = ''
  slot.stage.style.transformOrigin = ''
  slot.tiltAnimation?.cancel()
  slot.tiltAnimation = undefined
  if (
    animateSettle
    && prevTransform !== ''
    && typeof slot.stage.animate === 'function'
    && !prefersReducedMotion()
  ) {
    const rotateMatch = /rotateZ\(\s*([^)]+)\s*\)/iu.exec(prevTransform)
    try {
      slot.tiltAnimation = rotateMatch?.[1] !== undefined
        ? slot.stage.animate(
          [{ rotate: rotateMatch[1] }, { rotate: '0deg' }],
          { duration: 140, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        )
        : slot.stage.animate(
          [{ transform: prevTransform }, { transform: 'rotateZ(0deg)' }],
          { duration: 140, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', composite: 'add' },
        )
    } catch (error) {
      if (!(error instanceof DOMException)) {
        console.debug('[ui-avenlo-pet] WAAPI drag settle animate fallback:', error)
      }
    }
  }
}

/**
 * Trigger a damped elastic squash-and-stretch impact deformation anchored at the given contact edge.
 * @param slot Target pet slot state.
 * @param depth Peak compression scale along the impact axis.
 * @param edge Viewport edge where contact occurred.
 */
export function startStageSquash(
  slot: PetSlotState,
  depth: number = SQ_SQUASH,
  edge: WebContactEdge = 'floor',
): void {
  if (prefersReducedMotion()) return
  slot.squashAnimation?.cancel()
  slot.stage.style.transform = ''
  const originMap: Readonly<Record<WebContactEdge, string>> = {
    floor: '50% 100%',
    ceiling: '50% 0%',
    left: '0% 50%',
    right: '100% 50%',
  }
  slot.stage.style.transformOrigin = originMap[edge]
  const depthTag = depth.toFixed(3)
  slot.root.dataset.petSquash = depthTag
  if (typeof slot.stage.animate === 'function') {
    const horizontal = edge === 'left' || edge === 'right'
    const frames = Array.from({ length: 21 }, (_, index) => {
      const primary = squashScale(index / 20, depth)
      const secondary = 1 / Math.sqrt(Math.max(0.25, primary))
      const sx = Math.round((horizontal ? primary : secondary) * 10_000) / 10_000
      const sy = Math.round((horizontal ? secondary : primary) * 10_000) / 10_000
      return { transform: `scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`, offset: index / 20 }
    })
    try {
      slot.squashAnimation = slot.stage.animate(frames, { duration: SQ_DURATION_MS, easing: 'linear' })
    } catch (error) {
      if (!(error instanceof DOMException)) {
        console.debug('[ui-avenlo-pet] WAAPI squash animate fallback:', error)
      }
    }
  }
  if (slot.squashTimer !== undefined) clearTimeout(slot.squashTimer)
  slot.squashTimer = setTimeout(() => {
    slot.squashTimer = undefined
    slot.stage.style.transformOrigin = ''
    if (slot.root.dataset.petSquash === depthTag) delete slot.root.dataset.petSquash
  }, SQ_DURATION_MS)
}

/**
 * Abort any active drag, flight, or autonomous walk motion on a slot and return it to `idle`.
 * @param slot Target pet slot.
 * @param animateTiltSettle Whether to ease stage tilt back to upright.
 */
export function stopActiveMotion(slot: PetSlot, animateTiltSettle = false): void {
  const prevKind = slot.motionKind
  cancelMotionRaf(slot)
  activeWalkCleanups.get(slot)?.()
  slot.cancelActiveDrag?.()
  slot.dragging = false
  slot.flightVelocity = null
  if (prevKind === 'drag' || prevKind === 'flight') {
    clearStageTilt(slot, animateTiltSettle)
    slot.stageFx.setSlingshotLine(null)
  }
  if (prevKind !== 'idle') {
    setMotionKind(slot, 'idle')
  }
}

/**
 * Trigger a short damped shake CSS class on a slot's root container.
 * @param slot Target pet slot state.
 */
export function triggerRootShake(slot: PetSlotState): void {
  if (prefersReducedMotion()) return
  slot.root.classList.remove('avenlo-web-pet-shaking')
  void slot.root.offsetWidth
  slot.root.classList.add('avenlo-web-pet-shaking')
  if (slot.shakeTimer !== undefined) clearTimeout(slot.shakeTimer)
  slot.shakeTimer = setTimeout(() => {
    slot.shakeTimer = undefined
    slot.root.classList.remove('avenlo-web-pet-shaking')
  }, SHAKE_DURATION_MS)
}

/** Target coordinates and optional clip/return parameters for a host-directed `walk-to` command. */
export interface WebPetWalkToTarget {
  readonly x: number
  readonly y: number
  readonly clip?: string | undefined
  readonly returnAfterMs?: number | undefined
}

/** Carrier state hooks required by the Web pet motion, idle-loop, and gaze controller. */
export interface WebPetMotionHost {
  readonly layout: WebPetLayoutController
  isDisposed(): boolean
  isPanicHidden(): boolean
  hasSlots(): boolean
  getSlot(petId: string): PetSlot | undefined
  getAllSlots(): Iterable<PetSlot>
  cancelActiveHostCommand(slot: PetSlotState): void
  onMotionIdle?(slot: PetSlotState): void
}

/** Controller governing physics flights, autonomous walking, idle scheduling, and pointer gaze. */
export interface WebPetMotionController {
  canRunIdleLoop(slot: PetSlotState): boolean
  armIdleLoop(slot: PetSlotState): void
  startWalkMove(slot: PetSlot, clipName: string, movement: PetMovement): void
  startWalkTo(slot: PetSlot, target: WebPetWalkToTarget): boolean
  startFlight(slot: PetSlot, vxInit: number, vyInit: number): boolean
  dispose(): void
}

/**
 * Create the Web pet motion controller for physics flights, walking, idle scheduling, and pointer gaze.
 * @param host Carrier callbacks and slot registry accessors.
 * @returns Motion controller with lifecycle cleanup.
 */
export function createWebPetMotionController(host: WebPetMotionHost): WebPetMotionController {
  const { layout } = host
  const walkReturnTimers = new Map<PetSlotState, ReturnType<typeof setTimeout>>()

  const onSlotIdle = host.onMotionIdle === undefined
    ? undefined
    : (slot: PetSlotState): void => {
      if (!host.isDisposed() && host.getSlot(slot.petId) === slot) {
        host.onMotionIdle?.(slot)
      }
    }
  if (onSlotIdle !== undefined) {
    controllerIdleListeners.add(onSlotIdle)
  }

  const clearWalkReturnTimer = (slot: PetSlotState): void => {
    const existing = walkReturnTimers.get(slot)
    if (existing !== undefined) {
      clearTimeout(existing)
      walkReturnTimers.delete(slot)
    }
  }

  const measureLiveStageGeometry = (slot: PetSlotState): {
    readonly stageW: number
    readonly stageH: number
    readonly offsetLeft: number
    readonly offsetTop: number
  } => {
    const stageRect = slot.stage.getBoundingClientRect()
    const stageW = slot.stage.offsetWidth > 0
      ? slot.stage.offsetWidth
      : (stageRect.width > 0 ? stageRect.width : slot.bounds.width)
    const stageH = slot.stage.offsetHeight > 0
      ? slot.stage.offsetHeight
      : (stageRect.height > 0 ? stageRect.height : slot.bounds.height)
    const offsetLeft = slot.stage.offsetLeft > 0 ? slot.stage.offsetLeft : 0
    const offsetTop = slot.stage.offsetTop > 0 ? slot.stage.offsetTop : 0
    return { stageW, stageH, offsetLeft, offsetTop }
  }

  const readWalkOrigin = (slot: PetSlotState): { readonly x: number; readonly y: number } => {
    const startRect = slot.root.getBoundingClientRect()
    const hasRootBox = startRect.width > 0 || startRect.height > 0
    const hasExplicitLeft = slot.root.style.left.endsWith('px')
    const hasExplicitTop = slot.root.style.top.endsWith('px')
    return {
      x: hasRootBox && !hasExplicitLeft ? startRect.left : slot.bounds.x,
      y: hasRootBox && !hasExplicitTop ? startRect.top : slot.bounds.y,
    }
  }

  const clampMotionLanding = (
    slot: PetSlotState,
    x: number,
    y: number,
  ): { readonly x: number; readonly y: number } =>
    clampPointToBounds(x, y, measureLiveDragBounds(slot, layout.getLeftSidebarAvoidanceWidth()))

  const settleMotionPosition = (slot: PetSlotState, x: number, y: number): void => {
    const clamped = clampMotionLanding(slot, x, y)
    layout.applyFreePosition(slot, clamped.x, clamped.y)
  }

  const canRunIdleLoop = (slot: PetSlotState): boolean =>
    !host.isDisposed()
    && !host.isPanicHidden()
    && slot.root.dataset.panicHidden !== 'true'
    && slot.visible
    && slot.active !== undefined
    && !slot.sleeping
    && !slot.softSleeping
    && !slot.speaking
    && !slot.callSpeaking
    && slot.affectPhase !== 'tail-slap'
    && slot.affectPhase !== 'sulking'
    && slot.workState === 'idle'
    && slot.motionKind === 'idle'
    && slot.activeCommandId === undefined
    && !prefersReducedMotion()

  let armIdleLoop = (_slot: PetSlotState): void => {}

  const runWalkInterpolation = (
    slot: PetSlot,
    params: {
      readonly fromX: number
      readonly fromY: number
      readonly toX: number
      readonly toY: number
      readonly clipName: string | undefined
      readonly movement: PetMovement
      readonly onArrived?: () => void
    },
  ): void => {
    const { fromX, fromY, toX, toY, clipName, movement, onArrived } = params
    clearWalkReturnTimer(slot)
    activeWalkCleanups.get(slot)?.()
    cancelMotionRaf(slot)
    setMotionKind(slot, 'move')

    const leadMs = Math.max(0, movement.leadSec * 1000)
    const tailMs = Math.max(0, movement.tailSec * 1000)
    const nominalMs = Math.max(900, leadMs + 1500 + tailMs)
    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
    let walkEndTimer: ReturnType<typeof setTimeout> | undefined
    let finished = false
    let maxProgress = 0

    const cleanupWalk = (): void => {
      finished = true
      if (walkEndTimer !== undefined) {
        clearTimeout(walkEndTimer)
        walkEndTimer = undefined
      }
      clearWalkReturnTimer(slot)
      if (activeWalkCleanups.get(slot) === cleanupWalk) {
        activeWalkCleanups.delete(slot)
      }
    }
    activeWalkCleanups.set(slot, cleanupWalk)

    const finishWalk = (): void => {
      if (finished || slot.motionKind !== 'move') return
      cleanupWalk()
      cancelMotionRaf(slot)
      setMotionKind(slot, 'idle')
      settleMotionPosition(slot, toX, toY)
      host.onMotionIdle?.(slot)
      playBaseLoop(slot)
      armIdleLoop(slot)
      onArrived?.()
    }

    if (clipName !== undefined) {
      playClip(slot, clipName, false, finishWalk, undefined, finishWalk)
    }

    const stepWalk = (frameTime: number): void => {
      if (finished || host.isDisposed() || slot.motionKind !== 'move') return
      slot.motionRafId = undefined
      const hasVideoDuration = clipName !== undefined
        && slot.currentClipName === clipName
        && Number.isFinite(slot.video.duration)
        && slot.video.duration > 0
      const videoDurMs = hasVideoDuration ? slot.video.duration * 1000 : nominalMs
      const minTravelMs = Math.min(400, Math.max(120, videoDurMs * 0.4))
      let effectiveLeadMs = leadMs
      let effectiveTailMs = tailMs
      if (effectiveLeadMs + effectiveTailMs + minTravelMs > videoDurMs) {
        const availPadMs = Math.max(0, videoDurMs - minTravelMs)
        const padTotal = effectiveLeadMs + effectiveTailMs
        if (padTotal > 0) {
          const ratio = availPadMs / padTotal
          effectiveLeadMs *= ratio
          effectiveTailMs *= ratio
        } else {
          effectiveLeadMs = 0
          effectiveTailMs = 0
        }
      }
      const travelMs = Math.max(minTravelMs, videoDurMs - effectiveLeadMs - effectiveTailMs)
      const wallElapsed = Math.max(0, frameTime - startedAt)
      const useVideoClock = hasVideoDuration
        && slot.video.readyState >= 2
        && Number.isFinite(slot.video.currentTime)
        && slot.video.currentTime >= 0
        && (!slot.video.paused || slot.video.ended || slot.video.currentTime > 0)
      const clockMs = useVideoClock ? slot.video.currentTime * 1000 : wallElapsed
      const rawProgress = clockMs <= effectiveLeadMs
        ? 0
        : clockMs < effectiveLeadMs + travelMs
          ? (clockMs - effectiveLeadMs) / travelMs
          : 1
      const progress = Math.max(maxProgress, Math.min(1, rawProgress))
      maxProgress = progress
      if (progress > 0) {
        const nextX = fromX + (toX - fromX) * progress
        const nextY = fromY + (toY - fromY) * progress
        layout.applyFreePosition(slot, nextX, nextY)
      }
      if (progress >= 1) {
        if (clipName === undefined || slot.video.ended || wallElapsed >= videoDurMs + 400) {
          finishWalk()
          return
        }
        if (walkEndTimer === undefined) {
          const remainingMs = Math.max(effectiveTailMs, videoDurMs - clockMs)
          const safetyMs = Math.min(8000, Math.max(150, Math.round(remainingMs) + 400))
          walkEndTimer = setTimeout(() => {
            walkEndTimer = undefined
            finishWalk()
          }, safetyMs)
        }
        return
      }
      if (wallElapsed > videoDurMs + 1200) {
        finishWalk()
        return
      }
      if (typeof window.requestAnimationFrame === 'function') {
        slot.motionRafId = window.requestAnimationFrame(stepWalk)
      }
    }

    if (typeof window.requestAnimationFrame === 'function') {
      slot.motionRafId = window.requestAnimationFrame(stepWalk)
    } else {
      walkEndTimer = setTimeout(() => {
        walkEndTimer = undefined
        finishWalk()
      }, nominalMs)
    }
  }

  const startWalkMove = (slot: PetSlot, clipName: string, movement: PetMovement): void => {
    const origin = readWalkOrigin(slot)
    const { stageW, stageH } = measureLiveStageGeometry(slot)
    const heroRect = getHeroHeadlineRect()
    if (heroRect !== undefined) {
      const petTop = origin.y
      const petBottom = petTop + stageH
      if (petTop < heroRect.bottom + 16 && petBottom > heroRect.top - 16) {
        playClip(slot, clipName, false, () => {
          playBaseLoop(slot)
          armIdleLoop(slot)
        })
        return
      }
    }
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
    const leftAvoid = layout.getLeftSidebarAvoidanceWidth()
    const rightAvoid = layout.getRightbarAvoidanceWidth()
    const plan = planWebWalkTarget({
      currentX: origin.x,
      facing: slot.facing,
      stageWidth: stageW,
      viewportWidth: vw,
      movement,
      ...(leftAvoid > 0 ? { minX: leftAvoid + 16 } : {}),
      ...(rightAvoid > 0 ? { maxX: vw - stageW - rightAvoid - 16 } : {}),
    })
    if (plan === null) {
      playClip(slot, clipName, false, () => {
        playBaseLoop(slot)
        armIdleLoop(slot)
      })
      return
    }
    const composerRect = getComposerAvoidanceRect()
    if (composerRect !== undefined) {
      const sweepLeft = Math.min(origin.x, plan.targetX)
      const sweepRight = Math.max(origin.x, plan.targetX) + stageW
      const sweepTop = origin.y
      const sweepBottom = sweepTop + stageH
      const hitsComposer = sweepLeft < composerRect.right + 16
        && sweepRight > composerRect.left - 16
        && sweepTop < composerRect.bottom + 16
        && sweepBottom > composerRect.top - 16
      if (hitsComposer) {
        playClip(slot, clipName, false, () => {
          playBaseLoop(slot)
          armIdleLoop(slot)
        })
        return
      }
    }
    if (slot.facing !== plan.direction) {
      slot.facing = plan.direction
      applyVideoFacing(slot)
    }
    runWalkInterpolation(slot, {
      fromX: origin.x,
      fromY: origin.y,
      toX: plan.targetX,
      toY: origin.y,
      clipName,
      movement,
    })
  }

  const startWalkTo = (slot: PetSlot, target: WebPetWalkToTarget): boolean => {
    if (
      host.isDisposed()
      || host.isPanicHidden()
      || slot.root.dataset.panicHidden === 'true'
      || !slot.visible
      || slot.sleeping
      || slot.softSleeping
      || slot.fixed
      || slot.dragging
      || slot.motionKind === 'drag'
      || slot.motionKind === 'flight'
      || slot.active === undefined
      || prefersReducedMotion()
      || !Number.isFinite(target.x)
      || !Number.isFinite(target.y)
    ) {
      return false
    }
    const origin = readWalkOrigin(slot)
    const clampedTarget = clampMotionLanding(slot, target.x, target.y)
    if (Math.hypot(clampedTarget.x - origin.x, clampedTarget.y - origin.y) < 8) {
      return false
    }
    if (slot.motionKind === 'move') {
      stopActiveMotion(slot)
    }
    clearIdleLoop(slot)
    const actions = slot.active.catalog.actions
    const requestedClip = target.clip !== undefined && slot.active.assets.has(target.clip)
      ? target.clip
      : undefined
    const requestedAction = requestedClip === undefined
      ? undefined
      : actions.find(action => action.name === requestedClip)
    const fallbackMoveAction = actions.find(
      action => action.pool === 'move' && slot.active?.assets.has(action.name) === true,
    )
    const chosenClipName = requestedClip ?? fallbackMoveAction?.name
    const movement: PetMovement = requestedAction?.movement
      ?? fallbackMoveAction?.movement
      ?? { minDist: 48, maxDist: 480, leadSec: 0, tailSec: 0, margin: 16 }
    if (Math.abs(clampedTarget.x - origin.x) > 4) {
      const nextFacing = clampedTarget.x >= origin.x ? 'right' : 'left'
      if (slot.facing !== nextFacing) {
        slot.facing = nextFacing
        applyVideoFacing(slot)
      }
    }
    const returnAfterMs = target.returnAfterMs !== undefined
      && Number.isFinite(target.returnAfterMs)
      && target.returnAfterMs > 0
      ? Math.min(60_000, Math.round(target.returnAfterMs))
      : undefined
    runWalkInterpolation(slot, {
      fromX: origin.x,
      fromY: origin.y,
      toX: clampedTarget.x,
      toY: clampedTarget.y,
      clipName: chosenClipName,
      movement,
      ...(returnAfterMs === undefined ? {} : {
        onArrived: () => {
          const arrivedX = slot.bounds.x
          const arrivedY = slot.bounds.y
          const timer = setTimeout(() => {
            walkReturnTimers.delete(slot)
            if (
              host.isDisposed()
              || !slot.visible
              || slot.sleeping
              || slot.softSleeping
              || slot.fixed
              || slot.dragging
              || slot.motionKind !== 'idle'
              || slot.userDragged
            ) {
              return
            }
            if (Math.hypot(slot.bounds.x - arrivedX, slot.bounds.y - arrivedY) > 4) return
            startWalkTo(slot, {
              x: origin.x,
              y: origin.y,
              ...(target.clip === undefined ? {} : { clip: target.clip }),
            })
          }, returnAfterMs)
          walkReturnTimers.set(slot, timer)
        },
      }),
    })
    return true
  }

  const startFlight = (slot: PetSlot, vxInit: number, vyInit: number): boolean => {
    if (host.isDisposed() || !slot.visible || prefersReducedMotion()) return false
    clearWalkReturnTimer(slot)
    activeWalkCleanups.get(slot)?.()
    cancelMotionRaf(slot)
    clearIdleLoop(slot)
    host.cancelActiveHostCommand(slot)
    slot.dragging = false
    slot.userDragged = true
    slot.stageFx.setSlingshotLine(null)
    slot.flightVelocity = { vx: vxInit, vy: vyInit }
    setMotionKind(slot, 'flight')
    resetStageGaze(slot)

    const actions = slot.active?.catalog.actions ?? []
    if (!slot.sleeping) {
      const dragAction = chooseDrag(actions)
      if (dragAction !== undefined && slot.active?.assets.has(dragAction.name) === true && slot.currentClipName !== dragAction.name) {
        playClip(slot, dragAction.name, true)
      }
    }

    const startRect = slot.root.getBoundingClientRect()
    const stageRect = slot.stage.getBoundingClientRect()
    const fallbackStageW = stageRect.width > 0 ? stageRect.width : slot.bounds.width
    const fallbackStageH = stageRect.height > 0 ? stageRect.height : slot.bounds.height
    const hasRootBox = startRect.width > 0 || startRect.height > 0
    const originX = hasRootBox ? startRect.left : slot.bounds.x
    const originY = hasRootBox ? startRect.top : slot.bounds.y
    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
    let x = originX
    let y = originY
    let vx = vxInit
    let vy = vyInit
    let lastAt = startedAt
    let lastBubbleSyncX = x
    let lastBubbleSyncY = y
    let previousGrounded = false
    let shakeUntil = 0
    let deferredDizzy = false

    const stepFlight = (frameTime: number): void => {
      if (host.isDisposed() || slot.motionKind !== 'flight') return
      slot.motionRafId = undefined
      const rawDt = (frameTime - lastAt) / 1000
      const dt = Math.min(Math.max(rawDt, 0.001), MAX_STEP_DT)
      lastAt = frameTime

      const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
      const vh = typeof window !== 'undefined' ? window.innerHeight : 800
      // 每帧读取无 transform 影响的布局几何，确保撞墙弹出多行气泡时宠物躯体仍紧贴视口四边绝不出界。
      const liveStageW = slot.stage.offsetWidth > 0 ? slot.stage.offsetWidth : fallbackStageW
      const liveStageH = slot.stage.offsetHeight > 0 ? slot.stage.offsetHeight : fallbackStageH
      const liveOffsetLeft = slot.stage.offsetLeft > 0 ? slot.stage.offsetLeft : 0
      const liveOffsetTop = slot.stage.offsetTop > 0 ? slot.stage.offsetTop : 0
      const leftAvoid = layout.getLeftSidebarAvoidanceWidth()
      const bounds = computeWebThrowBounds(
        liveStageW, liveStageH, vw, vh, isCompactMobileViewport(), liveOffsetLeft, liveOffsetTop,
        leftAvoid > 0 ? leftAvoid + 16 : 0,
        slot.root.offsetWidth > 0 ? slot.root.offsetWidth : liveStageW,
      )
      if (x < bounds.minX) x = bounds.minX
      else if (x > bounds.maxX) x = bounds.maxX
      if (y < bounds.minY) y = bounds.minY
      else if (y > bounds.maxY) y = bounds.maxY
      const physics = toWebPhysicsParams(slot.physics)
      const fallingVy = vy
      const substeps = throwSubsteps(vx, vy, dt)
      const stepDt = dt / substeps
      let anyBounced = false
      let strongestHit: WebThrowHit | null = null
      let floorImpactSpeed = 0
      let prevVy = vy
      let result = throwStep({ x, y, vx, vy }, stepDt, bounds, physics)
      for (let i = 0; i < substeps; i += 1) {
        if (i > 0) {
          if (result.atRest) break
          prevVy = result.vy
          result = throwStep(result, stepDt, bounds, physics)
        }
        if (!result.bounced) continue
        anyBounced = true
        if (result.hit !== null && (strongestHit === null || result.hit.speed > strongestHit.speed)) {
          strongestHit = result.hit
        }
        if (result.contacts.includes('floor')) {
          const hitFloorSpeed = result.hit?.edge === 'floor' ? result.hit.speed : 0
          floorImpactSpeed = Math.max(floorImpactSpeed, Math.abs(prevVy), hitFloorSpeed)
        }
      }

      x = result.x
      y = result.y
      vx = result.vx
      vy = result.vy
      slot.flightVelocity = { vx, vy }

      if (anyBounced && slot.physics.collisionShake && strongestHit !== null && strongestHit.speed >= 480) {
        shakeUntil = frameTime + 90
      }
      const jitter = frameTime < shakeUntil ? 3.5 : 0
      layout.applyFreePosition(
        slot,
        x + (jitter > 0 ? (Math.random() - 0.5) * jitter : 0),
        y + (jitter > 0 ? (Math.random() - 0.5) * jitter : 0),
      )
      if (slot.bubbleCtrl.element.dataset.visible === 'true' && (Math.abs(x - lastBubbleSyncX) >= 24 || Math.abs(y - lastBubbleSyncY) >= 24)) {
        lastBubbleSyncX = x
        lastBubbleSyncY = y
        slot.bubbleCtrl.syncPlacement()
      }

      const grounded = y >= bounds.maxY - 1
      const hitFloorThisFrame = floorImpactSpeed > 0 || (anyBounced && grounded)
      if (!anyBounced && !grounded && slot.squashTimer === undefined) {
        const leanDeg = Math.max(-18, Math.min(18, vx / 115))
        slot.stage.style.transformOrigin = '50% 45%'
        slot.stage.style.transform = Math.abs(leanDeg) > 0.2 ? `rotateZ(${leanDeg.toFixed(2)}deg)` : ''
      }

      const stageX = x + liveOffsetLeft
      const stageY = y + liveOffsetTop
      if (hitFloorThisFrame && !previousGrounded) {
        const impact = floorImpactSpeed > 0 ? floorImpactSpeed : Math.abs(fallingVy)
        startStageSquash(slot, landingSquash(impact), 'floor')
        if (impact >= 360) slot.stageFx.burstSparkles(stageX + liveStageW * 0.5, stageY + liveStageH * 0.92, 3)
      } else if (anyBounced && strongestHit !== null && strongestHit.edge !== 'floor') {
        startStageSquash(slot, landingSquash(strongestHit.speed), strongestHit.edge)
        const fxX = strongestHit.edge === 'left'
          ? stageX + 8
          : strongestHit.edge === 'right'
            ? stageX + liveStageW - 8
            : stageX + liveStageW * 0.5
        const fxY = strongestHit.edge === 'ceiling' ? stageY + 10 : stageY + liveStageH * 0.5
        slot.stageFx.burstSparkles(fxX, fxY, 3)
      }
      previousGrounded = grounded

      if (anyBounced && strongestHit !== null && strongestHit.speed >= (strongestHit.edge === 'floor' ? 1500 : 1100)) {
        const nowBounce = Date.now()
        if (nowBounce - slot.lastDizzyBounceAt >= 3500) {
          slot.lastDizzyBounceAt = nowBounce
          deferredDizzy = true
          slot.stageFx.spawnEmote(stageX + liveStageW * 0.72, Math.max(16, stageY + liveStageH * 0.14), 'anger')
          const line = DIZZY_BOUNCE_LINES[Math.floor(Math.random() * DIZZY_BOUNCE_LINES.length)]
          if (line !== undefined) slot.bubbleCtrl.showIfUnlocked(line, 3600, 'protest')
          if (slot.physics.collisionShake) triggerRootShake(slot)
        }
      }

      if (result.atRest || frameTime - startedAt > 12_000) {
        stopActiveMotion(slot, true)
        settleMotionPosition(slot, x, y)
        saveDraggedPosition(slot.petId, slot.bounds.x, slot.bounds.y)
        if (slot.bubbleCtrl.element.dataset.visible === 'true') slot.bubbleCtrl.syncPlacement()
        host.onMotionIdle?.(slot)
        if (deferredDizzy && !slot.sleeping) {
          const dizzyClip = findPreferredClip(slot, DIZZY_BOUNCE_CLIP_NAMES)
          if (dizzyClip !== undefined) {
            playClip(slot, dizzyClip.name, false, () => {
              playBaseLoop(slot)
              armIdleLoop(slot)
            })
            return
          }
        }
        playBaseLoop(slot)
        armIdleLoop(slot)
        return
      }

      if (typeof window.requestAnimationFrame === 'function') {
        slot.motionRafId = window.requestAnimationFrame(stepFlight)
      }
    }

    if (typeof window.requestAnimationFrame === 'function') {
      slot.motionRafId = window.requestAnimationFrame(stepFlight)
    }
    return true
  }

  const runIdleStep = (slot: PetSlot): void => {
    if (!canRunIdleLoop(slot) || slot.active === undefined) return
    const pack = slot.active
    const baseConfig: PetSchedulerConfig = {
      ...pack.catalog.scheduler,
      top: {
        idle: slot.frequency.idle,
        turn: slot.frequency.turn,
        move: slot.frequency.move,
      },
      action: slot.frequency.action,
    }
    const modulated = modulateSchedulerConfig(baseConfig, pack.catalog.actions, slot.companionState)
    const decision = chooseNext(pack.catalog.actions, modulated, {
      facing: slot.facing,
      fixed: slot.fixed,
      sleeping: false,
      ...(slot.currentClipName === undefined ? {} : { lastAction: slot.currentClipName }),
    }, Math.random)
    if (decision.kind === 'none' || decision.kind === 'idle' || !pack.assets.has(decision.action.name)) {
      armIdleLoop(slot)
      return
    }
    if (decision.kind === 'move' && !slot.fixed) {
      startWalkMove(slot, decision.action.name, decision.movement)
      return
    }
    const shouldFlip = decision.kind === 'turn'
    playClip(slot, decision.action.name, false, () => {
      if (shouldFlip) {
        slot.facing = slot.facing === 'left' ? 'right' : 'left'
        applyVideoFacing(slot)
      }
      playBaseLoop(slot)
      armIdleLoop(slot)
    })
  }

  armIdleLoop = (slot: PetSlotState): void => {
    clearIdleLoop(slot)
    if (!canRunIdleLoop(slot)) return
    const delayMs = 18_000 + Math.floor(Math.random() * 14_001)
    slot.idleTimer = setTimeout(() => {
      slot.idleTimer = undefined
      const fullSlot = host.getSlot(slot.petId)
      if (fullSlot !== undefined) runIdleStep(fullSlot)
    }, delayMs)
  }

  let gazeRafId: number | undefined
  let latestPointerX = 0
  const flushPointerGaze = (): void => {
    gazeRafId = undefined
    if (host.isDisposed()) return
    const reduced = prefersReducedMotion()
    const panic = host.isPanicHidden()
    for (const slot of host.getAllSlots()) {
      if (
        reduced
        || panic
        || !slot.visible
        || slot.root.dataset.panicHidden === 'true'
        || slot.dragging
        || slot.motionKind !== 'idle'
        || slot.sleeping
        || slot.affectPhase === 'sulking'
        || slot.affectPhase === 'tail-slap'
      ) {
        resetStageGaze(slot)
        continue
      }
      const rect = slot.stage.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) continue
      const cx = rect.left + rect.width * 0.5
      const normX = Math.max(-1, Math.min(1, (latestPointerX - cx) / 420))
      const gazeX = normX * 3
      slot.stage.style.setProperty('--pet-gaze-x', `${gazeX.toFixed(2)}px`)
      slot.stage.style.setProperty('--pet-gaze-rot', '0deg')
    }
  }
  const onWindowPointerMove = (event: PointerEvent): void => {
    if (host.isDisposed() || !host.hasSlots() || prefersReducedMotion()) return
    latestPointerX = event.clientX
    if (gazeRafId === undefined && typeof window.requestAnimationFrame === 'function') {
      gazeRafId = window.requestAnimationFrame(flushPointerGaze)
    }
  }
  window.addEventListener('pointermove', onWindowPointerMove, { passive: true })

  return {
    canRunIdleLoop,
    armIdleLoop,
    startWalkMove,
    startWalkTo,
    startFlight,
    dispose() {
      if (onSlotIdle !== undefined) {
        controllerIdleListeners.delete(onSlotIdle)
      }
      for (const timer of walkReturnTimers.values()) {
        clearTimeout(timer)
      }
      walkReturnTimers.clear()
      window.removeEventListener('pointermove', onWindowPointerMove)
      if (gazeRafId !== undefined && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(gazeRafId)
        gazeRafId = undefined
      }
    },
  }
}
