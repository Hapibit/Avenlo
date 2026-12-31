/**
 * Physics flight, screen-bound drag/slingshot, ambient walk movement, landing
 * squash animation, and home reset runner extracted from `pet-document.ts`.
 */
import type { PetMovement } from '@deepseek-ai/dsh-avenlo-pet/types'
import { chooseDrag } from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/schedule.ts'
import type { PetAffectReaction } from './pet-affect.ts'
import {
  clamp,
  pickDefined,
  pickWorkArea,
  prefersReducedMotion,
  runPetClientBestEffort,
  setShapeFacing,
} from './pet-document-types.ts'
import {
  DRAG_THRESHOLD, JUST_DRAGGED_MS, MAX_STEP_DT, PET_REF_WIDTH, SLINGSHOT_DOUBLE_MS, SQ_DURATION_MS, SQ_SQUASH,
  clampBoxToSpace, estimateReleaseVelocity, landingSquash, planBidirectionalTravel, pullAngle, screenOfBox,
  slingshotPower, slingshotVelocity, throwSpace, toPhysicsParams, trimTrail, type Rect, type ThrowSpace, type TravelPlan,
} from './pet-motion/index.ts'
import {
  clampDragBoxWithPeek, createDipDragSyncController, createPeekDragAllowance,
  filterDragPointerStep, integrateFlightSubsteps, resolveDragLockScreen,
} from './pet-motion/drag-guard.ts'
import {
  buildSquashKeyframes, computeBodyBox, computeHomeTarget,
  computeMoveProgress, computeWalkToProgress, createElementVideoTracker,
} from './pet-motion/video-sync.ts'
import type { Behavior, BodyBox, Motion, PetMotionHost, PetMotionShape, WalkToTarget } from './pet-motion/runner-types.ts'

export type { Behavior, BodyBox, Motion, PetMotionHost, PetMotionShape, WalkToTarget }

const SQUASH_ORIGINS: Readonly<Record<'floor' | 'ceiling' | 'left' | 'right', string>> = {
  floor: '50% 100%', ceiling: '50% 0%', left: '0% 50%', right: '100% 50%',
}

/** Optional renderer-bridge hooks supplied by `pet-document.ts` without widening shared `PetMotionHost`. */
export interface PetMotionRunnerOptions {
  readonly getCursorScreenPoint?: (generation: number) => Promise<{ x: number; y: number } | undefined>
}

/** Minimum impact speed (px/s) on side walls or ceiling to trigger dizzy bounce feedback. */
export const WALL_DIZZY_IMPACT_SPEED = 1100
/** Minimum impact speed (px/s) on floor landing to trigger dizzy bounce feedback. */
export const FLOOR_DIZZY_IMPACT_SPEED = 1500
/** Uncaptured drag inactivity recovery watchdog (ms). */
const DRAG_INACTIVITY_WATCHDOG_MS = 5_000
/** Short retry delay & cap when `walkReturnTimer` fires during transient motion. */
const WALK_RETURN_RETRY_MS = 400
const WALK_RETURN_MAX_RETRIES = 15

/** Whether a flight collision hit exceeds the edge-specific dizzy impact threshold. */
export const isDizzyImpact = (
  hit: { readonly edge: 'floor' | 'ceiling' | 'left' | 'right'; readonly speed: number },
): boolean => (
  hit.edge === 'floor' ? hit.speed >= FLOOR_DIZZY_IMPACT_SPEED : hit.speed >= WALL_DIZZY_IMPACT_SPEED
)

export function createPetMotionRunner<TShape extends PetMotionShape>(
  host: PetMotionHost<TShape>,
  runnerOptions?: PetMotionRunnerOptions,
) {
  const {
    view, container, body, getCurrent, getDisplays, getNormalScreen, getCurrentScreen, getNormalWindow, getViewport,
    setNormalScreen, workAreas, syncLivingRigState, stopAmbient, cancelHostCommands, playLocal, resumeWork,
    onWallImpact, applyAffectReaction, onWallImpactEmote, onBounceSound, setSlingshotLine, moveNative, syncInput,
    onDragActivated,
  } = host

  let squashTimer: ReturnType<typeof setTimeout> | undefined
  let walkReturnTimer: ReturnType<typeof setTimeout> | undefined
  let dragWatchdogTimer: ReturnType<typeof setTimeout> | undefined
  let walkCancelCallback: (() => void) | undefined
  let lastDizzyBounceAt = Number.NEGATIVE_INFINITY
  let lastPublishedMotionKey: string | undefined
  let lastCommittedClipShape: TShape | undefined
  let lastCommittedClipId: string | undefined
  const dipDragSync = createDipDragSyncController<TShape, Extract<Motion, { kind: 'drag' }>>({
    getCursorScreenPoint: runnerOptions?.getCursorScreenPoint,
    isActive: (shape, motion) => !shape.disposed && shape === getCurrent() && shape.motion === motion,
    onCorrected: (shape, motion, sampleNow) => {
      if (shape.motionFrame !== undefined) return
      if (sampleNow - motion.last > 32) motion.last = sampleNow - 16.67
      shape.motionFrame = view.requestAnimationFrame((time) => { dragStep(shape, motion, time) })
    },
  })
  const inputSync = { perf: Number.NEGATIVE_INFINITY, frame: Number.NaN, x: Number.NaN, y: Number.NaN }
  const videos = createElementVideoTracker()

  const resetMotionInputSync = (x: number, y: number): void => {
    inputSync.perf = performance.now(); inputSync.frame = Number.NaN; inputSync.x = x; inputSync.y = y
  }
  const maybeSyncMotionInput = (x: number, y: number, frameTime: number): void => {
    if (Number.isNaN(inputSync.frame)) inputSync.frame = frameTime
    if (Number.isFinite(inputSync.x) && Math.hypot(x - inputSync.x, y - inputSync.y) < 8) return
    const nowMs = performance.now()
    if (Math.max(nowMs - inputSync.perf, frameTime - inputSync.frame) < 100) return
    inputSync.perf = nowMs; inputSync.frame = frameTime; inputSync.x = x; inputSync.y = y
    syncInput()
  }

  const clearWalkReturn = (notifyCancel = false): void => {
    if (walkReturnTimer !== undefined) {
      clearTimeout(walkReturnTimer)
      walkReturnTimer = undefined
      if (notifyCancel) {
        const cb = walkCancelCallback
        walkCancelCallback = undefined
        cb?.()
      }
    }
    if (!notifyCancel) walkCancelCallback = undefined
  }

  const clearDragWatchdog = (): void => {
    if (dragWatchdogTimer !== undefined) {
      clearTimeout(dragWatchdogTimer)
      dragWatchdogTimer = undefined
    }
  }

  const clearTimers = (): void => {
    if (squashTimer !== undefined) { clearTimeout(squashTimer); squashTimer = undefined }
    clearWalkReturn(false)
    clearDragWatchdog()
    dipDragSync.reset()
    lastPublishedMotionKey = undefined
    lastCommittedClipShape = undefined
    lastCommittedClipId = undefined
  }

  const publishMotion = (): void => {
    const motion = getCurrent()?.motion
    const motionKey = motion === undefined
      ? 'idle'
      : motion.kind === 'drag'
        ? `drag:${String(motion.dragging)}`
        : motion.kind
    if (motionKey !== lastPublishedMotionKey) {
      lastPublishedMotionKey = motionKey
      container.dataset.petMotion = motion === undefined || (motion.kind === 'drag' && !motion.dragging)
        ? 'idle'
        : motion.kind
      syncLivingRigState()
    }
    const at = performance.now()
    if (motion === undefined) { Reflect.set(view, '__avenloPetMotion', { kind: 'idle', at }); return }
    if (motion.kind === 'flight') {
      Reflect.set(view, '__avenloPetMotion', { kind: 'flight', x: motion.x, y: motion.y, vx: motion.vx, vy: motion.vy, at })
    } else if (motion.kind === 'drag') {
      Reflect.set(view, '__avenloPetMotion', {
        kind: 'drag', dragging: motion.dragging, x: motion.x, y: motion.y, vx: motion.vx, vy: motion.vy, at,
      })
    } else if (motion.kind === 'walk-to') {
      Reflect.set(view, '__avenloPetMotion', pickDefined({
        kind: 'walk-to', x: motion.fromX, y: motion.fromY, toX: motion.toX, toY: motion.toY,
        returning: motion.returning, taskId: motion.taskId, priority: motion.priority, at,
      }))
    } else {
      Reflect.set(view, '__avenloPetMotion', { kind: 'move', x: motion.fromX, toX: motion.toX, at })
    }
  }

  const cancelMotionFrame = (shape: TShape): void => {
    if (shape.motionFrame !== undefined) view.cancelAnimationFrame(shape.motionFrame)
    shape.motionFrame = undefined
  }

  const clearDragTilt = (shape: TShape, animateSettle = false): void => {
    const layer = shape.squashLayer
    const prevTransform = layer.style.transform
    layer.style.transform = ''; layer.style.transformOrigin = ''
    if (animateSettle && prevTransform !== '' && typeof layer.animate === 'function' && !prefersReducedMotion(view)) {
      shape.squashAnimation?.cancel()
      runPetClientBestEffort('drag-tilt-settle-waapi', () => {
        shape.squashAnimation = layer.animate(
          [{ transform: prevTransform }, { transform: 'rotateZ(0deg)' }],
          { duration: 140, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        )
      })
    }
  }

  const clearClipAmbient = (shape: TShape, clipCommandId: string | undefined): void => {
    if (clipCommandId !== undefined && clipCommandId === shape.ambient) {
      stopAmbient(shape)
      if (shape === getCurrent()) delete container.dataset.petAction
    }
  }

  const clearMotionInternal = (shape: TShape, notifySettled: boolean): void => {
    const motion = shape.motion
    cancelMotionFrame(shape)
    clearWalkReturn(true)
    clearDragWatchdog()
    dipDragSync.reset()
    shape.motion = undefined
    if (motion?.kind === 'drag') { clearDragTilt(shape, true); setSlingshotLine?.(null) }
    if (motion && motion.kind !== 'move') clearClipAmbient(shape, motion.clipCommandId)
    if (motion?.kind === 'walk-to') {
      const cb = walkCancelCallback
      walkCancelCallback = undefined
      cb?.()
    }
    publishMotion()
    if (notifySettled && shape === getCurrent()) host.onMotionSettled?.()
  }

  const stopMotion = (shape: TShape): void => { clearMotionInternal(shape, true) }

  const stopMoveOnly = (shape: TShape): void => {
    if (shape.motion?.kind === 'move' || shape.motion?.kind === 'walk-to') stopMotion(shape)
    else clearWalkReturn(true)
  }

  const moveWindow = (shape: TShape, x: number, y: number, _width: number, _height: number, transient = false): void => {
    const normalWindow = getNormalWindow()
    const rx = Math.round(x), ry = Math.round(y)
    const size = { width: Math.round(normalWindow.width), height: Math.round(normalWindow.height) }
    if (!transient) setNormalScreen(rx, ry)
    const viewportToken = host.prepareViewportMove !== undefined
      ? host.prepareViewportMove(rx, ry, size)
      : (host.positionAnchor?.(rx, ry), undefined)
    moveNative(
      shape.appearance.generation,
      { x: rx, y: ry, width: size.width, height: size.height },
      transient,
      viewportToken,
    )
  }

  const bodyBox = (shape: TShape): BodyBox => {
    const { width, height } = getNormalWindow()
    return computeBodyBox(shape.element, width, height)
  }

  const displayPanels = (): Rect[] => {
    const displays = getDisplays()
    return displays.length > 0 ? displays.map(display => display.bounds) : workAreas()
  }

  const motionSpace = (box: BodyBox): ThrowSpace => throwSpace({
    areas: workAreas(), panels: displayPanels(), size: box.width, height: box.height, sideAllow: 0,
  })

  const startSquash = (
    shape: TShape,
    depth: number = SQ_SQUASH,
    edge: 'floor' | 'ceiling' | 'left' | 'right' = 'floor',
  ): void => {
    if (prefersReducedMotion(view)) return
    shape.squashAnimation?.cancel()
    const layer = shape.squashLayer
    layer.style.transform = ''
    const visualEdge = shape.facing === 'right' ? (edge === 'left' ? 'right' : edge === 'right' ? 'left' : edge) : edge
    layer.style.transformOrigin = SQUASH_ORIGINS[visualEdge]
    if (typeof layer.animate !== 'function') return
    const frames = buildSquashKeyframes(depth, edge === 'left' || edge === 'right')
    runPetClientBestEffort('landing-squash-waapi', () => {
      shape.squashAnimation = layer.animate(frames, { duration: SQ_DURATION_MS, easing: 'linear' })
    })
    container.dataset.petSquash = String(depth)
    if (squashTimer !== undefined) clearTimeout(squashTimer)
    squashTimer = setTimeout(() => {
      squashTimer = undefined
      layer.style.transformOrigin = ''
      if (container.dataset.petSquash === String(depth)) delete container.dataset.petSquash
    }, SQ_DURATION_MS)
  }

  const resumeAfterMotion = (shape: TShape, deferredReaction?: PetAffectReaction): void => {
    if (shape.sleep !== 'awake') return
    if (deferredReaction !== undefined && host.playReactionClip?.(shape, deferredReaction) === true) return
    resumeWork(shape)
  }

  const startFlight = (
    shape: TShape,
    vx: number,
    vy: number,
    origin?: { x: number; y: number },
    preservedClipCommandId?: string,
  ): boolean => {
    if (shape.disposed || shape !== getCurrent() || !Number.isFinite(vx) || !Number.isFinite(vy)) return false
    const box = bodyBox(shape)
    const space = motionSpace(box)
    if (space.areas.length === 0) return false
    const normalScreen = getNormalScreen(), normalWindow = getNormalWindow()
    const x = (origin?.x ?? normalScreen.x) + box.offsetX
    const y = (origin?.y ?? normalScreen.y) + box.offsetY
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false
    cancelMotionFrame(shape)
    let clipCommandId = preservedClipCommandId !== undefined && preservedClipCommandId === shape.ambient
      ? preservedClipCommandId : undefined
    if (clipCommandId === undefined && shape.sleep === 'awake') {
      const dragAction = chooseDrag(shape.appearance.catalog.actions)
      if (dragAction !== undefined && playLocal(shape, dragAction, true)) clipCommandId = shape.ambient
    }
    const now = performance.now()
    const lockScreen = shape.behavior.switches.lockScreen ? screenOfBox(space, x, y) : -1
    const motion: Motion = {
      kind: 'flight', clipCommandId, x, y, vx, vy, last: now, previousGrounded: false, lockScreen,
      body: box, width: normalWindow.width, height: normalWindow.height, started: now, shakeUntil: 0,
    }
    let cachedDisplays = getDisplays()
    let cachedSpace = space
    let deferredWallReaction: PetAffectReaction | undefined
    shape.motion = motion
    resetMotionInputSync(motion.x, motion.y)
    publishMotion()
    console.log(`[avenlo-pet] flight start x=${Math.round(x)} y=${Math.round(y)} vx=${Math.round(vx)} vy=${Math.round(vy)} lock=${lockScreen}`)
    const settleFlightSafely = (spaceForClamp: ThrowSpace, fallbackX: number, fallbackY: number): void => {
      const safeX = Number.isFinite(motion.x) ? motion.x : fallbackX
      const safeY = Number.isFinite(motion.y) ? motion.y : fallbackY
      const landed = spaceForClamp.areas.length > 0
        ? clampBoxToSpace(spaceForClamp, safeX, safeY, motion.lockScreen)
        : { x: safeX, y: safeY }
      motion.x = Number.isFinite(landed.x) ? landed.x : fallbackX
      motion.y = Number.isFinite(landed.y) ? landed.y : fallbackY
      clearMotionInternal(shape, false)
      moveWindow(shape, motion.x - motion.body.offsetX, motion.y - motion.body.offsetY, motion.width, motion.height)
      host.onMotionSettled?.()
      syncInput()
      resumeAfterMotion(shape, deferredWallReaction)
    }
    const step = (frameTime: number): void => {
      if (shape.disposed || shape !== getCurrent() || shape.motion !== motion) return
      shape.motionFrame = undefined
      const prevX = motion.x
      const prevY = motion.y
      try {
        const safeFrameTime = Number.isFinite(frameTime) ? frameTime : performance.now()
        const rawDt = (safeFrameTime - motion.last) / 1000
        const dt = Number.isFinite(rawDt) ? Math.min(Math.max(rawDt, 0), MAX_STEP_DT) : 0
        motion.last = safeFrameTime
        const latestDisplays = getDisplays()
        if (latestDisplays.length === 0 || latestDisplays !== cachedDisplays) {
          cachedDisplays = latestDisplays
          cachedSpace = motionSpace(motion.body)
        }
        const currentSpace = cachedSpace
        const physics = toPhysicsParams(shape.behavior.physics)
        const fallingVy = motion.vy
        const stepResult = integrateFlightSubsteps(motion, dt, currentSpace, physics, motion.lockScreen)
        if (!Number.isFinite(stepResult.x) || !Number.isFinite(stepResult.y)
          || !Number.isFinite(stepResult.vx) || !Number.isFinite(stepResult.vy)) {
          console.warn('[avenlo-pet] flight step produced non-finite state; aborting flight')
          settleFlightSafely(currentSpace, prevX, prevY)
          return
        }
        const { anyBounced, strongestHit, floorImpactSpeed, grounded } = stepResult
        motion.x = stepResult.x; motion.y = stepResult.y; motion.vx = stepResult.vx; motion.vy = stepResult.vy
        if (anyBounced && shape.behavior.physics.collisionShake && strongestHit !== null && strongestHit.speed >= 500) {
          motion.shakeUntil = safeFrameTime + 80
        }
        const shake = safeFrameTime < motion.shakeUntil ? 3 : 0
        moveWindow(shape, motion.x - motion.body.offsetX + (Math.random() - 0.5) * shake,
          motion.y - motion.body.offsetY + (Math.random() - 0.5) * shake, motion.width, motion.height, true)
        maybeSyncMotionInput(motion.x, motion.y, safeFrameTime)
        publishMotion()
        if ((floorImpactSpeed > 0 || (anyBounced && grounded)) && !motion.previousGrounded) {
          const impact = floorImpactSpeed > 0 ? floorImpactSpeed : fallingVy
          startSquash(shape, landingSquash(impact), 'floor')
          onBounceSound?.('floor', impact)
          console.log(`[avenlo-pet] landing y=${Math.round(motion.y)} impact=${Math.round(impact)}`)
        } else if (anyBounced && strongestHit !== null && strongestHit.edge !== 'floor') {
          startSquash(shape, landingSquash(strongestHit.speed), strongestHit.edge)
          onBounceSound?.(strongestHit.edge, strongestHit.speed)
        }
        motion.previousGrounded = grounded
        if (anyBounced && strongestHit !== null && isDizzyImpact(strongestHit) && Date.now() - lastDizzyBounceAt >= 3500) {
          lastDizzyBounceAt = Date.now()
          const wallReaction = onWallImpact(strongestHit.speed)
          applyAffectReaction(shape, wallReaction, { skipClip: true })
          if (wallReaction.preferredActions.length > 0) deferredWallReaction = wallReaction
          onWallImpactEmote?.()
        }
        if (anyBounced && strongestHit !== null && strongestHit.edge !== 'floor') {
          console.log(`[avenlo-pet] bounce ${strongestHit.edge} speed=${Math.round(strongestHit.speed)} `
            + `vx=${Math.round(motion.vx)} vy=${Math.round(motion.vy)}`)
        }
        if (stepResult.atRest || safeFrameTime - motion.started > 15000) {
          settleFlightSafely(currentSpace, prevX, prevY)
          console.log(`[avenlo-pet] flight rest x=${Math.round(motion.x)} y=${Math.round(motion.y)}`)
          return
        }
        shape.motionFrame = view.requestAnimationFrame(step)
      } catch (error: unknown) {
        console.warn('[avenlo-pet] flight step failed; recovering motion', error instanceof Error ? error.message : String(error))
        settleFlightSafely(cachedSpace, prevX, prevY)
      }
    }
    shape.motionFrame = view.requestAnimationFrame(step)
    return true
  }

  const notifyClipPlaying = (shape: TShape, commandId: string): void => {
    lastCommittedClipShape = shape
    lastCommittedClipId = commandId
    const motion = shape.motion
    if (motion?.kind === 'move' && motion.clipCommandId === commandId && !motion.clipCommitted) {
      motion.clipCommitted = true
      motion.started = performance.now()
      motion.wallStartedAt = Date.now()
      motion.activeVideo = videos.findFrontWithSrc(shape.element) ?? videos.resolveActive(shape.element)
    } else if (motion?.kind === 'walk-to' && motion.clipCommandId === commandId) {
      motion.clipCommitted = true
    }
  }

  const planMove = (
    shape: TShape,
    movement: PetMovement,
    options?: { readonly allowReverse?: boolean },
  ): TravelPlan | null => {
    if (shape.disposed || shape !== getCurrent() || shape.sleep !== 'awake' || shape.motion !== undefined) return null
    const box = bodyBox(shape), normalScreen = getNormalScreen()
    const scale = box.width / PET_REF_WIDTH
    const centerX = normalScreen.x + box.offsetX + box.width / 2
    const centerY = normalScreen.y + box.offsetY + box.height / 2
    const allAreas = workAreas()
    const lockedArea = shape.behavior.switches.lockScreen ? pickWorkArea(allAreas, centerX, centerY) : undefined
    const areas = shape.behavior.switches.lockScreen ? (lockedArea === undefined ? [] : [lockedArea]) : allAreas
    return planBidirectionalTravel({
      centerX, centerY, areas, bodyWidth: box.width, margin: movement.margin,
      dir: shape.facing === 'right' ? 1 : -1,
      minDist: movement.minDist * scale, maxDist: movement.maxDist * scale, random: Math.random,
      ...(options?.allowReverse === undefined ? {} : { allowReverse: options.allowReverse }),
    })
  }

  const startMove = (
    shape: TShape,
    movement: PetMovement,
    precomputedPlan?: TravelPlan,
    clipCommandId?: string,
  ): boolean => {
    if (shape.disposed || shape !== getCurrent() || shape.sleep !== 'awake' || shape.motion !== undefined) return false
    const plan = precomputedPlan ?? planMove(shape, movement)
    if (plan === null) {
      if (precomputedPlan === undefined) resumeWork(shape)
      return false
    }
    const box = bodyBox(shape), normalScreen = getNormalScreen(), normalWindow = getNormalWindow()
    const nominal = Math.max(0.1, movement.leadSec + 1.5 + movement.tailSec)
    const createdPerf = performance.now()
    const createdWallAt = Date.now()
    const initialFrontVideo = videos.findFrontWithSrc(shape.element)
    const alreadyCommitted = clipCommandId !== undefined && lastCommittedClipShape === shape && lastCommittedClipId === clipCommandId
    const awaitingClipCommit = clipCommandId !== undefined && !alreadyCommitted && videos.hasAnySource(shape.element)
    let maxProgress = 0
    const motion: Extract<Motion, { kind: 'move' }> = {
      kind: 'move', fromX: normalScreen.x, fromY: normalScreen.y, toX: plan.targetCenterX - box.width / 2 - box.offsetX,
      started: createdPerf, wallStartedAt: createdWallAt, lead: movement.leadSec * 1000, tail: movement.tailSec * 1000,
      nominal: nominal * 1000, width: normalWindow.width, height: normalWindow.height,
      ...(clipCommandId === undefined ? {} : { clipCommandId }),
      clipCommitted: !awaitingClipCommit,
      initialFrontVideo,
      activeVideo: awaitingClipCommit ? null : (videos.findFrontWithSrc(shape.element) ?? videos.resolveActive(shape.element)),
    }
    shape.motion = motion
    resetMotionInputSync(motion.fromX, motion.fromY)
    publishMotion()
    console.log(`[avenlo-pet] move start from=${Math.round(motion.fromX)} to=${Math.round(motion.toX)}`)
    const step = (frameTime: number): void => {
      if (shape.disposed || shape !== getCurrent() || shape.motion !== motion) return
      shape.motionFrame = undefined
      if (!motion.clipCommitted) {
        const currentFront = videos.findFrontWithSrc(shape.element)
        if (currentFront !== null && currentFront !== motion.initialFrontVideo) {
          motion.clipCommitted = true
          motion.started = frameTime
          motion.wallStartedAt = Date.now()
          motion.activeVideo = currentFront
        } else {
          const waitElapsed = Math.max(Math.max(0, frameTime - createdPerf), Date.now() - createdWallAt)
          if (waitElapsed >= Math.max(motion.nominal * 2, 10_000)) {
            clearMotionInternal(shape, false)
            host.onMotionSettled?.()
            syncInput()
            resumeAfterMotion(shape)
            return
          }
          shape.motionFrame = view.requestAnimationFrame(step)
          return
        }
      }
      const video = motion.activeVideo !== null && motion.activeVideo.isConnected
        ? motion.activeVideo
        : videos.resolveActive(shape.element)
      const { progress, timedOut, elapsed, duration } = computeMoveProgress({
        video, startedPerf: motion.started, wallStartedAt: motion.wallStartedAt,
        frameTime, nowWall: Date.now(), lead: motion.lead, tail: motion.tail, nominal: motion.nominal, maxProgress,
      })
      maxProgress = progress
      const moveX = motion.fromX + (motion.toX - motion.fromX) * progress
      moveWindow(shape, moveX, motion.fromY, motion.width, motion.height, true)
      maybeSyncMotionInput(moveX, motion.fromY, frameTime)
      publishMotion()
      if (timedOut || progress >= 1 || elapsed > duration + 50) {
        clearMotionInternal(shape, false)
        moveWindow(shape, motion.toX, motion.fromY, motion.width, motion.height)
        host.onMotionSettled?.()
        syncInput()
        console.log(`[avenlo-pet] move end x=${Math.round(motion.toX)}`)
        resumeAfterMotion(shape)
        return
      }
      shape.motionFrame = view.requestAnimationFrame(step)
    }
    shape.motionFrame = view.requestAnimationFrame(step)
    return true
  }

  const startWalkTo = (shape: TShape, target: WalkToTarget): boolean => {
    if (shape.disposed || shape !== getCurrent() || shape.sleep !== 'awake') return false
    if (shape.motion !== undefined) {
      if (shape.motion.kind === 'drag' || shape.motion.kind === 'flight') return false
      stopMotion(shape)
    }
    clearWalkReturn(true)
    const box = bodyBox(shape), normalScreen = getNormalScreen(), normalWindow = getNormalWindow()
    const area = pickWorkArea(workAreas(), target.x, target.y)
    const rawToX = target.x - box.width / 2 - box.offsetX, rawToY = target.y - box.height / 2 - box.offsetY
    const clampedToX = area ? clamp(rawToX, area.x - box.offsetX, area.x + area.width - box.width - box.offsetX) : rawToX
    const clampedToY = area ? clamp(rawToY, area.y - box.offsetY, area.y + area.height - box.height - box.offsetY) : rawToY
    const originX = normalScreen.x, originY = normalScreen.y

    const runSegment = (fromX: number, fromY: number, toX: number, toY: number, returning: boolean): void => {
      if (shape.disposed || shape !== getCurrent() || shape.sleep !== 'awake') return
      if (Math.abs(toX - fromX) > 4) setShapeFacing(shape, toX - fromX > 0 ? 'right' : 'left')
      const initialFrontVideo = videos.findFrontWithSrc(shape.element)
      const clipCommandId = target.onStartClip?.(returning)
      const alreadyCommitted = clipCommandId === undefined
        || (lastCommittedClipShape === shape && lastCommittedClipId === clipCommandId)
        || !videos.hasAnySource(shape.element)
      const dist = Math.hypot(toX - fromX, toY - fromY)
      const leadMs = Math.max(0, (target.leadSec ?? 0) * 1000), tailMs = Math.max(0, (target.tailSec ?? 0) * 1000)
      const travelBodyMs = dist < 1 ? 0 : clamp(Math.round((dist / 240) * 1000), 450, 4500)
      const durationMs = Math.max(1, leadMs + travelBodyMs + tailMs)
      const wallStartedAt = Date.now()
      let lastWallAt = wallStartedAt, lastVideoSec: number | undefined, gaitClockMs = 0, maxProgress = 0
      walkCancelCallback = target.onCancel
      const motion: Extract<Motion, { kind: 'walk-to' }> = pickDefined({
        kind: 'walk-to' as const, fromX, fromY, toX, toY, originX, originY, started: performance.now(),
        durationMs, width: normalWindow.width, height: normalWindow.height, returning,
        taskId: target.taskId, priority: target.priority, clipCommandId,
        clipCommitted: alreadyCommitted, initialFrontVideo,
      })
      shape.motion = motion
      resetMotionInputSync(fromX, fromY)
      publishMotion()

      const finishSegment = (): void => {
        walkCancelCallback = undefined
        cancelMotionFrame(shape)
        shape.motion = undefined
        clearClipAmbient(shape, motion.clipCommandId)
        publishMotion()
        moveWindow(shape, toX, toY, motion.width, motion.height, false)
        host.onMotionSettled?.()
        syncInput()
        if (!returning) {
          target.onArrive?.()
          if (target.returnAfterMs !== undefined && target.returnAfterMs > 0 && !shape.disposed && shape === getCurrent()) {
            walkCancelCallback = target.onCancel
            const scheduleReturn = (delayMs: number, retriesLeft: number): void => {
              walkReturnTimer = setTimeout(() => {
                walkReturnTimer = undefined
                if (shape.disposed || shape !== getCurrent() || shape.sleep !== 'awake') {
                  const cb = walkCancelCallback; walkCancelCallback = undefined; cb?.(); return
                }
                if (shape.motion !== undefined) {
                  if (retriesLeft > 0) {
                    scheduleReturn(WALK_RETURN_RETRY_MS, retriesLeft - 1)
                    return
                  }
                  const cb = walkCancelCallback; walkCancelCallback = undefined; cb?.(); return
                }
                runSegment(toX, toY, originX, originY, true)
              }, delayMs)
            }
            scheduleReturn(target.returnAfterMs, WALK_RETURN_MAX_RETRIES)
          } else { resumeAfterMotion(shape) }
        } else {
          target.onReturn?.()
          resumeAfterMotion(shape)
        }
      }
      if (dist < 1) { finishSegment(); return }
      const step = (frameTime: number): void => {
        if (shape.disposed || shape !== getCurrent() || shape.motion !== motion) return
        shape.motionFrame = undefined
        const nowWall = Date.now()
        const currentFront = videos.findFrontWithSrc(shape.element)
        if (motion.clipCommitted !== true && currentFront !== null && currentFront !== motion.initialFrontVideo) {
          motion.clipCommitted = true
        }
        const video = motion.clipCommitted === true ? (currentFront ?? videos.resolveActive(shape.element)) : null
        const walkStep = computeWalkToProgress({
          video, startedPerf: motion.started, wallStartedAt, frameTime, nowWall, lastWallAt,
          lastVideoSec, gaitClockMs, leadMs, travelBodyMs, durationMs, maxProgress,
        })
        lastWallAt = nowWall
        gaitClockMs = walkStep.gaitClockMs
        lastVideoSec = walkStep.lastVideoSec
        maxProgress = walkStep.progress
        const walkX = fromX + (toX - fromX) * walkStep.progress
        const walkY = fromY + (toY - fromY) * walkStep.progress
        moveWindow(shape, walkX, walkY, motion.width, motion.height, true)
        maybeSyncMotionInput(walkX, walkY, frameTime)
        publishMotion()
        if (walkStep.timedOut || walkStep.progress >= 1) { finishSegment(); return }
        shape.motionFrame = view.requestAnimationFrame(step)
      }
      shape.motionFrame = view.requestAnimationFrame(step)
    }

    runSegment(originX, originY, clampedToX, clampedToY, false)
    return true
  }

  const returnHome = (shape: TShape): void => {
    const normalScreen = getNormalScreen(), normalWindow = getNormalWindow()
    const target = computeHomeTarget(shape.behavior.home, normalScreen, normalWindow, workAreas(), displayPanels())
    stopMotion(shape)
    moveWindow(shape, target.x, target.y, normalWindow.width, normalWindow.height)
  }

  const dragMotion = (): Extract<Motion, { kind: 'drag' }> | undefined => {
    const motion = getCurrent()?.motion
    return motion?.kind === 'drag' ? motion : undefined
  }

  const dragStep = (shape: TShape, motion: Extract<Motion, { kind: 'drag' }>, frameTime: number, immediate = false): void => {
    if (shape.disposed || shape !== getCurrent() || shape.motion !== motion) return
    shape.motionFrame = undefined
    const elapsed = frameTime - motion.last
    const dt = elapsed > 0 ? Math.min(0.1, elapsed / 1000) : (immediate ? 0 : 1 / 60)
    motion.last = Math.max(frameTime, motion.last)
    let { x, y, targetX, targetY } = motion
    const box = motion.bodyMetrics ?? bodyBox(shape)
    const latestDisplays = getDisplays()
    const spaceRefreshed = motion.lockDisplays !== latestDisplays || latestDisplays.length === 0 || motion.dragSpace === undefined
    let dragSpace = motion.dragSpace
    if (spaceRefreshed || dragSpace === undefined) {
      motion.lockDisplays = latestDisplays
      dragSpace = motionSpace(box)
      motion.dragSpace = dragSpace
      delete motion.lockScreen
    }
    const dragLock = resolveDragLockScreen(
      dragSpace, motion.startWindowX + box.offsetX, motion.startWindowY + box.offsetY,
      shape.behavior.switches.lockScreen, motion.lockScreen,
    )
    motion.lockScreen = dragLock
    if (motion.peekAllowanceChecked !== true && dragSpace.areas.length > 0) {
      motion.peekAllowanceChecked = true
      const allowance = createPeekDragAllowance(
        dragSpace, motion.startWindowX + box.offsetX, motion.startWindowY + box.offsetY, dragLock,
      )
      if (allowance !== undefined) motion.peekAllowance = allowance
    }
    if (dragSpace.areas.length > 0) {
      const clampedPos = clampDragBoxWithPeek(
        dragSpace, x + box.offsetX, y + box.offsetY, dragLock, motion.peekAllowance,
      )
      x = clampedPos.x - box.offsetX; y = clampedPos.y - box.offsetY
      const clampedTarget = clampDragBoxWithPeek(
        dragSpace, targetX + box.offsetX, targetY + box.offsetY, dragLock, motion.peekAllowance,
      )
      targetX = clampedTarget.x - box.offsetX; targetY = clampedTarget.y - box.offsetY
    }
    const follow = immediate ? 1 : -Math.expm1(-(24 + 48 * shape.behavior.physics.force) * dt)
    x += (targetX - x) * follow; y += (targetY - y) * follow
    const settled = Math.round(x) === Math.round(targetX) && Math.round(y) === Math.round(targetY)
    if (settled) { x = targetX; y = targetY }
    if (motion.peekAllowance !== undefined && dragSpace.areas.length > 0) {
      if (clampDragBoxWithPeek(dragSpace, x + box.offsetX, y + box.offsetY, dragLock, motion.peekAllowance).enteredWorkArea) {
        delete motion.peekAllowance
      }
    }
    const moved = Math.round(x) !== Math.round(motion.x) || Math.round(y) !== Math.round(motion.y)
    motion.vx = dt > 0 ? (x - motion.x) / dt : 0; motion.vy = dt > 0 ? (y - motion.y) / dt : 0
    motion.x = x; motion.y = y
    if (moved) {
      motion.pendingTransientCommit = true
      if (!immediate) moveWindow(shape, x, y, motion.width, motion.height, true)
      else host.positionAnchor?.(Math.round(x), Math.round(y))
    }
    if (motion.dragging && !immediate) {
      const targetTiltDeg = clamp(motion.vx / 140, -14, 14)
      motion.tiltDeg += (targetTiltDeg - motion.tiltDeg) * (1 - Math.exp(-dt / 0.055))
      const visualTiltDeg = motion.tiltDeg * (shape.facing === 'right' ? -1 : 1)
      if (motion.tiltOriginSet !== true) { motion.tiltOriginSet = true; shape.squashLayer.style.transformOrigin = '50% 20%' }
      const nextTilt = Math.abs(visualTiltDeg) > 0.05 ? `rotateZ(${visualTiltDeg.toFixed(2)}deg)` : ''
      if (nextTilt !== motion.lastTiltTransform) { motion.lastTiltTransform = nextTilt; shape.squashLayer.style.transform = nextTilt }
      if (motion.sling && setSlingshotLine !== undefined) {
        const box = motion.bodyMetrics ?? bodyBox(shape), vp = getViewport?.() ?? { x: 0, y: 0 }
        const cx = motion.x + box.offsetX + box.width / 2, cy = motion.y + box.offsetY + box.height / 2
        setSlingshotLine({
          anchorX: motion.anchorX - vp.x, anchorY: motion.anchorY - vp.y, currentX: cx - vp.x, currentY: cy - vp.y,
          power: slingshotPower(Math.hypot(cx - motion.anchorX, cy - motion.anchorY), box.width),
        })
      }
    }
    publishMotion()
    if (!immediate && (!settled || (motion.dragging && Math.abs(motion.tiltDeg) >= 0.08))) {
      shape.motionFrame = view.requestAnimationFrame((time) => { dragStep(shape, motion, time) })
    }
  }

  const finishDrag = (shape: TShape, cancelled: boolean, clearDragPointer: () => void): void => {
    const motion = dragMotion()
    if (motion === undefined) return
    const wasDragging = motion.dragging, preservedClipCommandId = motion.clipCommandId, now = performance.now()
    if (wasDragging && !cancelled && shape.motionFrame !== undefined) { cancelMotionFrame(shape); dragStep(shape, motion, now, true) }
    const releasePointerCapture = (): void => {
      if (motion.pointerId !== undefined && typeof body.hasPointerCapture === 'function' && body.hasPointerCapture(motion.pointerId)) {
        runPetClientBestEffort('motion-release-pointer-capture', () => { body.releasePointerCapture(motion.pointerId as number) })
      }
    }
    const commitRestingPosition = (forceIfMoved: boolean): void => {
      const normalScreen = getNormalScreen()
      const displaced = forceIfMoved
        && (Math.round(motion.x) !== Math.round(normalScreen.x) || Math.round(motion.y) !== Math.round(normalScreen.y))
      if (motion.pendingTransientCommit !== true && !displaced) return
      motion.pendingTransientCommit = false
      if (!shape.disposed && shape === getCurrent()) {
        moveWindow(shape, motion.x, motion.y, motion.width, motion.height, false)
      }
    }
    const finalize = (shouldResume: boolean): void => {
      commitRestingPosition(false)
      clearMotionInternal(shape, false); releasePointerCapture(); clearDragPointer()
      host.onMotionSettled?.(); syncInput()
      if (shouldResume) resumeAfterMotion(shape)
    }
    if (cancelled || wasDragging) shape.lastPressAt = 0
    if (!wasDragging) {
      const stalled = shape.ambient === undefined && shape.timer === undefined
        && (shape.commands?.size ?? 0) === 0 && shape.sleep === 'awake'
      finalize(stalled)
      return
    }
    shape.justDraggedUntil = now + JUST_DRAGGED_MS
    if (cancelled) { finalize(true); return }
    let velocity: { vx: number; vy: number } | null
    const physics = toPhysicsParams(shape.behavior.physics)
    if (motion.sling) {
      const box = bodyBox(shape)
      const pullX = motion.x + box.offsetX + box.width / 2 - motion.anchorX
      const pullY = motion.y + box.offsetY + box.height / 2 - motion.anchorY
      const dist = Math.hypot(pullX, pullY), power = slingshotPower(dist, box.width)
      velocity = slingshotVelocity(pullAngle(pullX, pullY), power, physics.throwPower)
      console.log(`[avenlo-pet] sling dist=${Math.round(dist)} power=${power.toFixed(2)} `
        + `vx=${Math.round(velocity.vx)} vy=${Math.round(velocity.vy)}`)
    } else {
      velocity = estimateReleaseVelocity(motion.trail, now, physics)
      if (velocity !== null) {
        console.log(`[avenlo-pet] release vx=${Math.round(velocity.vx)} vy=${Math.round(velocity.vy)} `
          + `|v|=${Math.round(Math.hypot(velocity.vx, velocity.vy))}`)
      } else console.log('[avenlo-pet] release place')
    }
    if (velocity !== null && Math.hypot(velocity.vx, velocity.vy) >= 1) {
      cancelMotionFrame(shape); dipDragSync.reset(); shape.motion = undefined; clearDragTilt(shape, true); setSlingshotLine?.(null)
      releasePointerCapture(); clearDragPointer()
      if (startFlight(shape, velocity.vx, velocity.vy, { x: motion.x, y: motion.y }, preservedClipCommandId)) {
        syncInput(); return
      }
      commitRestingPosition(true)
      clearClipAmbient(shape, preservedClipCommandId)
      publishMotion(); host.onMotionSettled?.(); syncInput(); resumeAfterMotion(shape)
      return
    }
    finalize(true)
  }

  const armDragInactivityWatchdog = (shape: TShape, motion: Extract<Motion, { kind: 'drag' }>): void => {
    clearDragWatchdog()
    dragWatchdogTimer = setTimeout(() => {
      dragWatchdogTimer = undefined
      if (shape.disposed || shape !== getCurrent() || shape.motion !== motion) return
      finishDrag(shape, true, () => {})
    }, DRAG_INACTIVITY_WATCHDOG_MS)
  }

  const beginDragPress = (shape: TShape, event: MouseEvent, onPointerCaptured: (id: number) => void): void => {
    if (shape.motion !== undefined) stopMotion(shape)
    const now = performance.now(), sling = now - shape.lastPressAt < SLINGSHOT_DOUBLE_MS
    shape.lastPressAt = sling ? 0 : now
    const metrics = bodyBox(shape), currentScreen = getCurrentScreen?.() ?? getNormalScreen(), normalWindow = getNormalWindow()
    const pointerId = 'pointerId' in event && typeof event.pointerId === 'number' ? event.pointerId : undefined
    const dpr = Number.isFinite(view.devicePixelRatio) && view.devicePixelRatio > 0 ? view.devicePixelRatio : 1
    const motion: Extract<Motion, { kind: 'drag' }> = {
      kind: 'drag', dragging: false, clipCommandId: undefined, startScreenX: event.screenX, startScreenY: event.screenY,
      startWindowX: currentScreen.x, startWindowY: currentScreen.y, x: currentScreen.x, y: currentScreen.y,
      targetX: currentScreen.x, targetY: currentScreen.y, vx: 0, vy: 0, tiltDeg: 0, last: now, trail: [],
      sling, anchorX: currentScreen.x + metrics.offsetX + metrics.width / 2,
      anchorY: currentScreen.y + metrics.offsetY + metrics.height / 2, pointerId, pointerCaptured: false,
      width: normalWindow.width, height: normalWindow.height,
      bodyMetrics: metrics, lastScreenX: event.screenX, lastScreenY: event.screenY, lastMoveAt: now, lastDpr: dpr,
      pointerX: event.screenX, pointerY: event.screenY,
    }
    shape.motion = motion
    dipDragSync.begin(shape, motion, shape.appearance.generation)
    publishMotion()
    if (pointerId !== undefined && typeof body.setPointerCapture === 'function') {
      runPetClientBestEffort('motion-set-pointer-capture', () => {
        body.setPointerCapture(pointerId)
        motion.pointerCaptured = true
        onPointerCaptured(pointerId)
      })
    }
    armDragInactivityWatchdog(shape, motion)
    dipDragSync.poll(shape, motion, true)
  }

  const stepDragPointerMove = (shape: TShape, motion: Extract<Motion, { kind: 'drag' }>, event: MouseEvent): void => {
    armDragInactivityWatchdog(shape, motion)
    const now = performance.now()
    const filtered = filterDragPointerStep(motion, {
      screenX: event.screenX,
      screenY: event.screenY,
      movementX: event.movementX,
      movementY: event.movementY,
      devicePixelRatio: view.devicePixelRatio,
      now,
      dragging: motion.dragging,
      displayCount: getDisplays().length,
    })

    motion.lastScreenX = event.screenX
    motion.lastScreenY = event.screenY
    motion.lastMoveAt = now
    motion.lastDpr = filtered.curDpr
    motion.pointerX += filtered.stepX
    motion.pointerY += filtered.stepY
    if (filtered.isDpiSpike) dipDragSync.markDpiSpike(motion)
    dipDragSync.poll(shape, motion, filtered.isDpiSpike)

    const dx = motion.pointerX - motion.startScreenX
    const dy = motion.pointerY - motion.startScreenY
    if (!motion.dragging) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return
      motion.dragging = true
      shape.lastPressAt = 0
      const normalScreen = getNormalScreen()
      if (Math.round(motion.x) !== Math.round(normalScreen.x) || Math.round(motion.y) !== Math.round(normalScreen.y)) {
        motion.pendingTransientCommit = true
      }
      onDragActivated?.()
      if (shape.sleep === 'awake') {
        cancelHostCommands(shape)
        const dragAction = chooseDrag(shape.appearance.catalog.actions)
        if (dragAction && playLocal(shape, dragAction, true)) motion.clipCommandId = shape.ambient
      }
      publishMotion(); motion.last = now; syncInput()
    }
    if (filtered.isDpiSpike) {
      motion.trail = [{ t: now, x: motion.pointerX, y: motion.pointerY }]
    } else {
      motion.trail.push({ t: now, x: motion.pointerX, y: motion.pointerY })
      motion.trail = trimTrail(motion.trail, now)
    }
    motion.targetX = motion.startWindowX + dx; motion.targetY = motion.startWindowY + dy
    if (shape.motionFrame === undefined) {
      if (now - motion.last > 32) motion.last = now - 16.67
      shape.motionFrame = view.requestAnimationFrame((time) => { dragStep(shape, motion, time) })
    }
  }

  return {
    clearTimers, publishMotion, cancelMotionFrame, stopMotion, stopMoveOnly, moveWindow, bodyBox,
    displayPanels, motionSpace, startSquash, startFlight, planMove, startMove, notifyClipPlaying, startWalkTo, returnHome,
    dragMotion, finishDrag, beginDragPress, stepDragPointerMove,
  }
}
