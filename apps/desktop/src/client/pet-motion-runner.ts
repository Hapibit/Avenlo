/**
 * Physics flight, screen-bound drag/slingshot, ambient walk movement, landing
 * squash animation, and home reset runner extracted from `pet-document.ts`.
 */
import type { PetMovement, PetProfile } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetDesktopDisplay } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetFrequency, PetPhysics } from '@deepseek-ai/dsh-avenlo-pet/types'
import { chooseDrag } from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/schedule.ts'
import type { PetAffectReaction } from './pet-affect.ts'
import {
  DRAG_THRESHOLD,
  JUST_DRAGGED_MS,
  MAX_STEP_DT,
  PET_REF_WIDTH,
  SLINGSHOT_DOUBLE_MS,
  SQ_DURATION_MS,
  SQ_SQUASH,
  estimateReleaseVelocity,
  indexAtPoint,
  landingSquash,
  nearestIndex,
  planTravel,
  pullAngle,
  screenOfBox,
  slingshotPower,
  slingshotVelocity,
  squashScale,
  throwStepRegion,
  throwSubsteps,
  throwSpace,
  toPhysicsParams,
  trimTrail,
  type DragSample,
  type Rect,
  type ThrowHit,
  type ThrowSpace,
} from './pet-motion/index.ts'
import type { PetActionMeta } from '@deepseek-ai/dsh-avenlo-pet/types'

function requireLayoutItem<T>(item: T | undefined): T {
  if (item === undefined) throw new Error('pet: missing internal layout item')
  return item
}

export interface BodyBox {
  width: number
  height: number
  offsetX: number
  offsetY: number
}

export type Motion =
  | {
    kind: 'drag'
    dragging: boolean
    clipCommandId: string | undefined
    startScreenX: number
    startScreenY: number
    startWindowX: number
    startWindowY: number
    x: number
    y: number
    targetX: number
    targetY: number
    vx: number
    vy: number
    tiltDeg: number
    last: number
    trail: DragSample[]
    sling: boolean
    anchorX: number
    anchorY: number
    pointerId: number | undefined
    width: number
    height: number
    pendingTransientCommit?: boolean
  }
  | {
    kind: 'flight'
    clipCommandId: string | undefined
    x: number
    y: number
    vx: number
    vy: number
    last: number
    previousGrounded: boolean
    lockScreen: number
    body: BodyBox
    width: number
    height: number
    started: number
    shakeUntil: number
  }
  | {
    kind: 'move'
    fromX: number
    fromY: number
    toX: number
    started: number
    lead: number
    tail: number
    nominal: number
    width: number
    height: number
    pendingTransientCommit?: boolean
  }
  | {
    kind: 'walk-to'
    fromX: number
    fromY: number
    toX: number
    toY: number
    originX: number
    originY: number
    started: number
    durationMs: number
    width: number
    height: number
    returning: boolean
    taskId?: string
    priority?: 'foreground' | 'background'
    clipCommandId?: string
  }

export interface WalkToTarget {
  readonly x: number
  readonly y: number
  readonly clip?: string
  readonly returnAfterMs?: number
  readonly taskId?: string
  readonly priority?: 'foreground' | 'background'
  readonly leadSec?: number
  readonly tailSec?: number
  readonly onStartClip?: (returning: boolean) => string | undefined
  readonly onArrive?: () => void
  readonly onReturn?: () => void
  readonly onCancel?: () => void
}

export interface Behavior {
  frequency: PetFrequency
  physics: PetPhysics
  switches: { clickSound: boolean; notifications: boolean; lockScreen: boolean; tray: boolean }
  fixed: boolean
  home?: Pick<PetProfile, 'anchor' | 'offsetX' | 'offsetY'>
}

export interface PetMotionShape {
  appearance: { generation: number; catalog: { actions: readonly PetActionMeta[] } }
  element: HTMLDivElement
  squashLayer: HTMLDivElement
  disposed: boolean
  facing: 'left' | 'right'
  sleep: 'awake' | 'starting' | 'sleeping' | 'waking'
  ambient: string | undefined
  motion: Motion | undefined
  motionFrame: number | undefined
  lastPressAt: number
  justDraggedUntil: number
  squashAnimation: Animation | undefined
  behavior: Behavior
}

export interface PetMotionHost<TShape extends PetMotionShape = PetMotionShape> {
  readonly view: Window
  readonly container: HTMLElement
  readonly body: HTMLElement
  readonly getCurrent: () => TShape | undefined
  readonly getDisplays: () => readonly PetDesktopDisplay[]
  readonly getNormalScreen: () => { x: number; y: number }
  /** Optional current rendered window screen origin (e.g. during transient edge-peek offsets); falls back to `getNormalScreen()`. */
  readonly getCurrentScreen?: () => { x: number; y: number }
  readonly getNormalWindow: () => { width: number; height: number }
  readonly getViewport?: () => { x: number; y: number }
  readonly setNormalScreen: (x: number, y: number) => void
  readonly workAreas: () => Rect[]
  readonly syncLivingRigState: () => void
  readonly stopAmbient: (shape: TShape) => void
  readonly cancelHostCommands: (shape: TShape) => void
  readonly playLocal: (shape: TShape, action: PetActionMeta, loop: boolean) => boolean
  readonly resumeWork: (shape: TShape) => void
  readonly isInteractiveBubbleLock: () => boolean
  readonly setStatus: (text: string, ttl?: number) => void
  readonly onWallImpact: (speed: number) => PetAffectReaction
  readonly applyAffectReaction: (
    shape: TShape,
    reaction: PetAffectReaction,
    options?: { readonly skipClip?: boolean },
  ) => void
  readonly playReactionClip?: (shape: TShape, reaction: PetAffectReaction) => boolean
  readonly onWallImpactEmote?: () => void
  readonly onBounceSound?: (edge: 'floor' | 'ceiling' | 'left' | 'right', speed: number) => void
  readonly setSlingshotLine?: (input: {
    anchorX: number
    anchorY: number
    currentX: number
    currentY: number
    power: number
  } | null) => void
  readonly moveNative: (
    generation: number,
    bounds: { x: number; y: number; width: number; height: number },
    transient?: boolean,
  ) => void
  readonly syncInput: () => void
  readonly onDragActivated?: () => void
  readonly onCloseMenu?: () => void
}

export function createPetMotionRunner<TShape extends PetMotionShape>(host: PetMotionHost<TShape>) {
  const {
    view, container, body, getCurrent, getDisplays, getNormalScreen, getCurrentScreen, getNormalWindow, getViewport, setNormalScreen,
    workAreas, syncLivingRigState, stopAmbient, cancelHostCommands, playLocal, resumeWork,
    onWallImpact, applyAffectReaction, onWallImpactEmote, onBounceSound, setSlingshotLine, moveNative, syncInput,
    onDragActivated,
  } = host

  let squashTimer: ReturnType<typeof setTimeout> | undefined
  let walkReturnTimer: ReturnType<typeof setTimeout> | undefined
  let walkCancelCallback: (() => void) | undefined
  let lastDizzyBounceAt = Number.NEGATIVE_INFINITY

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

  const clearTimers = (): void => {
    if (squashTimer !== undefined) {
      clearTimeout(squashTimer)
      squashTimer = undefined
    }
    clearWalkReturn(false)
  }

  const publishMotion = (): void => {
    const motion = getCurrent()?.motion
    container.dataset.petMotion = motion?.kind ?? 'idle'
    syncLivingRigState()
    if (motion === undefined) { Reflect.set(view, '__avenloPetMotion', { kind: 'idle', at: performance.now() }); return }
    if (motion.kind === 'flight') {
      Reflect.set(view, '__avenloPetMotion', {
        kind: 'flight', x: motion.x, y: motion.y, vx: motion.vx, vy: motion.vy, at: performance.now(),
      })
    } else if (motion.kind === 'drag') {
      Reflect.set(view, '__avenloPetMotion', {
        kind: 'drag', dragging: motion.dragging, x: motion.x, y: motion.y, vx: motion.vx, vy: motion.vy, at: performance.now(),
      })
    } else if (motion.kind === 'walk-to') {
      Reflect.set(view, '__avenloPetMotion', {
        kind: 'walk-to',
        x: motion.fromX,
        y: motion.fromY,
        toX: motion.toX,
        toY: motion.toY,
        returning: motion.returning,
        ...(motion.taskId === undefined ? {} : { taskId: motion.taskId }),
        ...(motion.priority === undefined ? {} : { priority: motion.priority }),
        at: performance.now(),
      })
    } else {
      Reflect.set(view, '__avenloPetMotion', { kind: 'move', x: motion.fromX, toX: motion.toX, at: performance.now() })
    }
  }

  const cancelMotionFrame = (shape: TShape): void => {
    if (shape.motionFrame !== undefined) view.cancelAnimationFrame(shape.motionFrame)
    shape.motionFrame = undefined
  }

  const clearDragTilt = (shape: TShape, animateSettle = false): void => {
    const layer = shape.squashLayer
    const prevTransform = layer.style.transform
    layer.style.transform = ''
    layer.style.transformOrigin = ''
    if (
      animateSettle
      && prevTransform !== ''
      && typeof layer.animate === 'function'
      && !(typeof view.matchMedia === 'function' && view.matchMedia('(prefers-reduced-motion: reduce)').matches)
    ) {
      shape.squashAnimation?.cancel()
      try {
        shape.squashAnimation = layer.animate(
          [{ transform: prevTransform }, { transform: 'rotateZ(0deg)' }],
          { duration: 140, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        )
      } catch { /* 旧版渲染器不支持 WAAPI 时直接归零。 */ }
    }
  }

  const stopMotion = (shape: TShape): void => {
    const motion = shape.motion
    cancelMotionFrame(shape)
    clearWalkReturn(true)
    shape.motion = undefined
    if (motion?.kind === 'drag') {
      clearDragTilt(shape, true)
      setSlingshotLine?.(null)
    }
    if ((motion?.kind === 'drag' || motion?.kind === 'flight' || motion?.kind === 'walk-to')
      && motion.clipCommandId !== undefined
      && motion.clipCommandId === shape.ambient) {
      stopAmbient(shape)
      if (shape === getCurrent()) delete container.dataset.petAction
    }
    if (motion?.kind === 'walk-to') {
      const cb = walkCancelCallback
      walkCancelCallback = undefined
      cb?.()
    }
    publishMotion()
  }

  const stopMoveOnly = (shape: TShape): void => {
    if (shape.motion?.kind === 'move' || shape.motion?.kind === 'walk-to') stopMotion(shape)
    else clearWalkReturn(true)
  }

  const moveWindow = (shape: TShape, x: number, y: number, _width: number, _height: number, transient = false): void => {
    const normalWindow = getNormalWindow()
    if (!transient) setNormalScreen(Math.round(x), Math.round(y))
    moveNative(
      shape.appearance.generation,
      { x: Math.round(x), y: Math.round(y), width: Math.round(normalWindow.width), height: Math.round(normalWindow.height) },
      transient,
    )
  }

  const bodyBox = (shape: TShape): BodyBox => {
    const normalWindow = getNormalWindow()
    const width = Math.max(1, normalWindow.width)
    const height = Math.max(1, normalWindow.height)
    const video = shape.element.querySelector<HTMLVideoElement>('video.is-front')
      ?? shape.element.querySelector<HTMLVideoElement>('video')
    const intrinsicWidth = video?.videoWidth ?? 0
    const intrinsicHeight = video?.videoHeight ?? 0
    const aspect = intrinsicWidth > 0 && intrinsicHeight > 0 ? intrinsicWidth / intrinsicHeight : 16 / 9
    let bodyWidth = width
    let bodyHeight = width / aspect
    if (bodyHeight > height) { bodyHeight = height; bodyWidth = height * aspect }
    return { width: bodyWidth, height: bodyHeight, offsetX: (width - bodyWidth) / 2, offsetY: (height - bodyHeight) / 2 }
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
    if (typeof view.matchMedia === 'function' && view.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    shape.squashAnimation?.cancel()
    const layer = shape.squashLayer
    layer.style.transform = ''
    const visualEdge = shape.facing === 'right'
      ? (edge === 'left' ? 'right' : edge === 'right' ? 'left' : edge)
      : edge
    const originMap: Readonly<Record<'floor' | 'ceiling' | 'left' | 'right', string>> = {
      floor: '50% 100%',
      ceiling: '50% 0%',
      left: '0% 50%',
      right: '100% 50%',
    }
    layer.style.transformOrigin = originMap[visualEdge]
    if (typeof layer.animate !== 'function') return
    const horizontal = edge === 'left' || edge === 'right'
    const frames = Array.from({ length: 21 }, (_, index) => {
      const primary = squashScale(index / 20, depth)
      const secondary = 1 / Math.sqrt(Math.max(0.25, primary))
      const sx = Math.round((horizontal ? primary : secondary) * 10_000) / 10_000
      const sy = Math.round((horizontal ? secondary : primary) * 10_000) / 10_000
      return { transform: `scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`, offset: index / 20 }
    })
    try {
      shape.squashAnimation = layer.animate(frames, { duration: SQ_DURATION_MS, easing: 'linear' })
    } catch { /* 旧版渲染器不支持 WAAPI 时保持无挤压。 */ }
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
    if (deferredReaction !== undefined && host.playReactionClip?.(shape, deferredReaction) === true) {
      return
    }
    resumeWork(shape)
  }

  const startFlight = (
    shape: TShape,
    vx: number,
    vy: number,
    origin?: { x: number; y: number },
    preservedClipCommandId?: string,
  ): boolean => {
    if (shape.disposed || shape !== getCurrent()) return false
    const box = bodyBox(shape)
    const space = motionSpace(box)
    if (space.areas.length === 0) return false
    const normalScreen = getNormalScreen()
    const normalWindow = getNormalWindow()
    const windowX = origin?.x ?? normalScreen.x
    const windowY = origin?.y ?? normalScreen.y
    const x = windowX + box.offsetX
    const y = windowY + box.offsetY
    cancelMotionFrame(shape)
    let clipCommandId = preservedClipCommandId !== undefined && preservedClipCommandId === shape.ambient
      ? preservedClipCommandId
      : undefined
    if (clipCommandId === undefined && shape.sleep === 'awake') {
      const dragAction = chooseDrag(shape.appearance.catalog.actions)
      if (dragAction !== undefined && playLocal(shape, dragAction, true)) {
        clipCommandId = shape.ambient
      }
    }
    const now = performance.now()
    const lockScreen = shape.behavior.switches.lockScreen ? screenOfBox(space, x, y) : -1
    const motion: Motion = {
      kind: 'flight', clipCommandId, x, y, vx, vy, last: now, previousGrounded: false, lockScreen, body: box,
      width: normalWindow.width, height: normalWindow.height, started: now, shakeUntil: 0,
    }
    let deferredWallReaction: PetAffectReaction | undefined
    shape.motion = motion
    publishMotion()
    console.log(`[avenlo-pet] flight start x=${Math.round(x)} y=${Math.round(y)} vx=${Math.round(vx)} vy=${Math.round(vy)} lock=${lockScreen}`)
    const step = (frameTime: number): void => {
      if (shape.disposed || shape !== getCurrent() || shape.motion !== motion) return
      shape.motionFrame = undefined
      const rawDt = (frameTime - motion.last) / 1000
      const dt = Math.min(Math.max(rawDt, 0), MAX_STEP_DT)
      motion.last = frameTime
      const currentSpace = motionSpace(motion.body)
      const physics = toPhysicsParams(shape.behavior.physics)
      const fallingVy = motion.vy
      const substeps = throwSubsteps(motion.vx, motion.vy, dt)
      const stepDt = dt / substeps
      let anyBounced = false
      let strongestHit: ThrowHit | null = null
      let floorImpactSpeed = 0
      let prevVy = motion.vy
      let result = throwStepRegion(motion, stepDt, currentSpace, physics, motion.lockScreen)
      for (let index = 0; index < substeps; index++) {
        if (index > 0) {
          if (result.atRest) break
          prevVy = result.vy
          result = throwStepRegion(result, stepDt, currentSpace, physics, motion.lockScreen)
        }
        if (!result.bounced) continue
        anyBounced = true
        const stepHit = result.hit
        if (stepHit !== null && (strongestHit === null || stepHit.speed > strongestHit.speed)) {
          strongestHit = stepHit
        }
        if (result.contacts.includes('floor')) {
          const hitFloorSpeed = stepHit?.edge === 'floor' ? stepHit.speed : 0
          floorImpactSpeed = Math.max(floorImpactSpeed, Math.abs(prevVy), hitFloorSpeed)
        }
      }
      motion.x = result.x
      motion.y = result.y
      motion.vx = result.vx
      motion.vy = result.vy
      if (anyBounced && shape.behavior.physics.collisionShake && strongestHit !== null && strongestHit.speed >= 500) {
        motion.shakeUntil = frameTime + 80
      }
      const shake = frameTime < motion.shakeUntil ? 3 : 0
      moveWindow(shape, motion.x - motion.body.offsetX + (Math.random() - 0.5) * shake,
        motion.y - motion.body.offsetY + (Math.random() - 0.5) * shake, motion.width, motion.height, true)
      publishMotion()
      const screenBounds = currentSpace.bounds[result.screen] ?? currentSpace.bounds[0]
      const grounded = screenBounds !== undefined && result.y >= screenBounds.maxY - 1
      const hitFloorThisFrame = floorImpactSpeed > 0 || (anyBounced && grounded)
      if (hitFloorThisFrame && !motion.previousGrounded) {
        const impact = floorImpactSpeed > 0 ? floorImpactSpeed : fallingVy
        startSquash(shape, landingSquash(impact), 'floor')
        onBounceSound?.('floor', impact)
        console.log(`[avenlo-pet] landing y=${Math.round(motion.y)} impact=${Math.round(impact)}`)
      } else if (anyBounced && strongestHit !== null && strongestHit.edge !== 'floor') {
        startSquash(shape, landingSquash(strongestHit.speed), strongestHit.edge)
        onBounceSound?.(strongestHit.edge, strongestHit.speed)
      }
      motion.previousGrounded = grounded
      if (anyBounced && strongestHit !== null && strongestHit.speed >= 650) {
        const nowBounce = Date.now()
        if (nowBounce - lastDizzyBounceAt >= 3500) {
          lastDizzyBounceAt = nowBounce
          const wallReaction = onWallImpact(strongestHit.speed)
          applyAffectReaction(shape, wallReaction, { skipClip: true })
          if (wallReaction.preferredActions.length > 0) {
            deferredWallReaction = wallReaction
          }
          onWallImpactEmote?.()
        }
      }
      if (anyBounced && strongestHit !== null && strongestHit.edge !== 'floor') {
        console.log(
          `[avenlo-pet] bounce ${strongestHit.edge} speed=${Math.round(strongestHit.speed)} vx=${Math.round(motion.vx)} vy=${Math.round(motion.vy)}`,
        )
      }
      if (result.atRest || frameTime - motion.started > 15000) {
        stopMotion(shape)
        moveWindow(shape, motion.x - motion.body.offsetX, motion.y - motion.body.offsetY, motion.width, motion.height)
        console.log(`[avenlo-pet] flight rest x=${Math.round(motion.x)} y=${Math.round(motion.y)}`)
        resumeAfterMotion(shape, deferredWallReaction)
        return
      }
      shape.motionFrame = view.requestAnimationFrame(step)
    }
    shape.motionFrame = view.requestAnimationFrame(step)
    return true
  }

  const videoListCache = new WeakMap<object, readonly HTMLVideoElement[]>()
  const resolveActiveVideo = (shape: TShape): HTMLVideoElement | null => {
    let videos = videoListCache.get(shape)
    if (videos === undefined || videos.length === 0 || videos.some(el => !el.isConnected)) {
      videos = Array.from(shape.element.querySelectorAll<HTMLVideoElement>('video'))
      videoListCache.set(shape, videos)
    }
    let fallbackFront: HTMLVideoElement | null = null
    let fallbackAnySrc: HTMLVideoElement | null = null
    let first: HTMLVideoElement | null = null
    for (let i = 0; i < videos.length; i += 1) {
      const element = videos[i]
      if (element === undefined) continue
      if (first === null) first = element
      const hasSrc = element.currentSrc !== ''
      const isFront = element.classList.contains('is-front')
      if (!isFront && hasSrc) return element
      if (fallbackAnySrc === null && hasSrc) fallbackAnySrc = element
      if (fallbackFront === null && isFront) fallbackFront = element
    }
    return fallbackAnySrc ?? fallbackFront ?? first
  }

  const startMove = (shape: TShape, movement: PetMovement): void => {
    if (shape.disposed || shape !== getCurrent() || shape.sleep !== 'awake' || shape.motion !== undefined) return
    const box = bodyBox(shape)
    const normalScreen = getNormalScreen()
    const normalWindow = getNormalWindow()
    const scale = box.width / PET_REF_WIDTH
    const centerX = normalScreen.x + box.offsetX + box.width / 2
    const centerY = normalScreen.y + box.offsetY + box.height / 2
    const allAreas = workAreas()
    const index = indexAtPoint(allAreas, centerX, centerY)
    const areas = shape.behavior.switches.lockScreen
      ? [requireLayoutItem(allAreas[index >= 0 ? index : nearestIndex(allAreas, centerX, centerY)])]
      : allAreas
    const plan = planTravel({
      centerX, centerY, areas, bodyWidth: box.width, margin: movement.margin,
      dir: shape.facing === 'right' ? 1 : -1,
      minDist: movement.minDist * scale, maxDist: movement.maxDist * scale, random: Math.random,
    })
    if (plan === null) { resumeWork(shape); return }
    const nominal = Math.max(0.1, movement.leadSec + 1.5 + movement.tailSec)
    const wallStartedAt = Date.now()
    const motion: Motion = {
      kind: 'move', fromX: normalScreen.x, fromY: normalScreen.y,
      toX: plan.targetCenterX - box.width / 2 - box.offsetX,
      started: performance.now(), lead: movement.leadSec * 1000, tail: movement.tailSec * 1000,
      nominal: nominal * 1000, width: normalWindow.width, height: normalWindow.height,
    }
    shape.motion = motion
    publishMotion()
    console.log(`[avenlo-pet] move start from=${Math.round(motion.fromX)} to=${Math.round(motion.toX)}`)
    const step = (frameTime: number): void => {
      if (shape.disposed || shape !== getCurrent() || shape.motion !== motion) return
      shape.motionFrame = undefined
      const video = resolveActiveVideo(shape)
      const mediaDuration = video !== null && Number.isFinite(video.duration) && video.duration > 0
        ? video.duration * 1000 : undefined
      const duration = mediaDuration ?? motion.nominal
      const frameElapsed = Math.max(0, frameTime - motion.started)
      const wallElapsed = Math.max(frameElapsed, Date.now() - wallStartedAt)
      const canUseMediaTime = mediaDuration !== undefined
        && video !== null
        && (video.ended || (!video.paused && Number.isFinite(video.currentTime) && video.currentTime > 0))
      const elapsed = canUseMediaTime
        ? (video.ended ? mediaDuration : video.currentTime * 1000)
        : wallElapsed
      const maxWallMs = Math.max(duration + 1_500, motion.nominal * 2, 10_000)
      const timedOut = wallElapsed >= maxWallMs
      const travel = Math.max(1, duration - motion.lead - motion.tail)
      let progress = 1
      if (!timedOut) {
        if (elapsed < motion.lead) progress = 0
        else if (elapsed < motion.lead + travel) progress = (elapsed - motion.lead) / travel
      }
      const x = motion.fromX + (motion.toX - motion.fromX) * progress
      moveWindow(shape, x, motion.fromY, motion.width, motion.height, true)
      publishMotion()
      if (timedOut || progress >= 1 || elapsed > duration + 50) {
        stopMotion(shape)
        moveWindow(shape, motion.toX, motion.fromY, motion.width, motion.height)
        console.log(`[avenlo-pet] move end x=${Math.round(motion.toX)}`)
        resumeAfterMotion(shape)
        return
      }
      shape.motionFrame = view.requestAnimationFrame(step)
    }
    shape.motionFrame = view.requestAnimationFrame(step)
  }

  const startWalkTo = (shape: TShape, target: WalkToTarget): boolean => {
    if (shape.disposed || shape !== getCurrent() || shape.sleep !== 'awake') return false
    if (shape.motion !== undefined) {
      if (shape.motion.kind === 'drag' || shape.motion.kind === 'flight') return false
      stopMotion(shape)
    }
    clearWalkReturn(true)

    const box = bodyBox(shape)
    const normalScreen = getNormalScreen()
    const normalWindow = getNormalWindow()
    const areas = workAreas()
    const targetIdx = indexAtPoint(areas, target.x, target.y)
    const area = areas[targetIdx >= 0 ? targetIdx : nearestIndex(areas, target.x, target.y)]
    const rawToX = target.x - box.width / 2 - box.offsetX
    const rawToY = target.y - box.height / 2 - box.offsetY
    const clampedToX = area === undefined
      ? rawToX
      : Math.max(area.x - box.offsetX, Math.min(rawToX, area.x + area.width - box.width - box.offsetX))
    const clampedToY = area === undefined
      ? rawToY
      : Math.max(area.y - box.offsetY, Math.min(rawToY, area.y + area.height - box.height - box.offsetY))
    const originX = normalScreen.x
    const originY = normalScreen.y

    const updateFacingForDelta = (dx: number): void => {
      if (Math.abs(dx) <= 4) return
      const desired: 'left' | 'right' = dx > 0 ? 'right' : 'left'
      if (shape.facing !== desired) {
        shape.facing = desired
        shape.element.style.transform = desired === 'right' ? 'scaleX(-1)' : ''
      }
    }

    const runSegment = (
      fromX: number,
      fromY: number,
      toX: number,
      toY: number,
      returning: boolean,
    ): void => {
      if (shape.disposed || shape !== getCurrent() || shape.sleep !== 'awake') return
      updateFacingForDelta(toX - fromX)
      const clipCommandId = target.onStartClip?.(returning)
      const dist = Math.hypot(toX - fromX, toY - fromY)
      const leadMs = Math.max(0, (target.leadSec ?? 0) * 1000)
      const tailMs = Math.max(0, (target.tailSec ?? 0) * 1000)
      const travelBodyMs = dist < 1 ? 0 : Math.max(450, Math.min(4500, Math.round((dist / 240) * 1000)))
      const durationMs = Math.max(1, leadMs + travelBodyMs + tailMs)
      const startedAt = performance.now()
      const wallStartedAt = Date.now()
      let lastWallAt = wallStartedAt
      let lastVideoSec: number | undefined
      let gaitClockMs = 0
      let maxProgress = 0

      walkCancelCallback = target.onCancel
      const motion: Motion = {
        kind: 'walk-to',
        fromX,
        fromY,
        toX,
        toY,
        originX,
        originY,
        started: startedAt,
        durationMs,
        width: normalWindow.width,
        height: normalWindow.height,
        returning,
        ...(target.taskId === undefined ? {} : { taskId: target.taskId }),
        ...(target.priority === undefined ? {} : { priority: target.priority }),
        ...(clipCommandId === undefined ? {} : { clipCommandId }),
      }
      shape.motion = motion
      publishMotion()

      const finishSegment = (): void => {
        walkCancelCallback = undefined
        const runningClipId = motion.clipCommandId
        cancelMotionFrame(shape)
        shape.motion = undefined
        if (runningClipId !== undefined && runningClipId === shape.ambient) {
          stopAmbient(shape)
          if (shape === getCurrent()) delete container.dataset.petAction
        }
        publishMotion()
        moveWindow(shape, toX, toY, motion.width, motion.height, false)
        if (!returning) {
          target.onArrive?.()
          if (
            target.returnAfterMs !== undefined
            && target.returnAfterMs > 0
            && !shape.disposed
            && shape === getCurrent()
          ) {
            walkCancelCallback = target.onCancel
            walkReturnTimer = setTimeout(() => {
              walkReturnTimer = undefined
              if (shape.disposed || shape !== getCurrent() || shape.sleep !== 'awake' || shape.motion !== undefined) {
                const cb = walkCancelCallback
                walkCancelCallback = undefined
                cb?.()
                return
              }
              runSegment(toX, toY, originX, originY, true)
            }, target.returnAfterMs)
          } else {
            resumeAfterMotion(shape)
          }
        } else {
          target.onReturn?.()
          resumeAfterMotion(shape)
        }
      }

      if (dist < 1) {
        finishSegment()
        return
      }

      const step = (frameTime: number): void => {
        if (shape.disposed || shape !== getCurrent() || shape.motion !== motion) return
        shape.motionFrame = undefined
        const nowWall = Date.now()
        const wallDt = Math.max(0, Math.min(100, nowWall - lastWallAt))
        lastWallAt = nowWall
        const wallElapsed = Math.max(frameTime - motion.started, nowWall - wallStartedAt)
        const video = resolveActiveVideo(shape)
        const mediaDuration = video !== null && Number.isFinite(video.duration) && video.duration > 0
          ? video.duration * 1000
          : undefined
        const playingVideo = video !== null
          && mediaDuration !== undefined
          && !video.paused
          && Number.isFinite(video.currentTime)
          && video.currentTime > 0
          ? { element: video, durationMs: mediaDuration }
          : undefined
        if (playingVideo !== undefined) {
          const curSec = playingVideo.element.currentTime
          if (lastVideoSec !== undefined) {
            const deltaMs = curSec >= lastVideoSec
              ? (curSec - lastVideoSec) * 1000
              : Math.max(0, playingVideo.durationMs - lastVideoSec * 1000 + curSec * 1000)
            gaitClockMs += Math.min(250, deltaMs > 0 ? deltaMs : wallDt)
          } else {
            gaitClockMs += wallDt
          }
          lastVideoSec = curSec
        } else {
          lastVideoSec = undefined
          gaitClockMs += wallDt
        }
        const cycleMs = mediaDuration ?? 900
        const gaitPhase = playingVideo !== undefined
          ? ((playingVideo.element.currentTime * 1000) % cycleMs) / cycleMs
          : (gaitClockMs % cycleMs) / cycleMs
        const maxWallMs = Math.max(durationMs + 1_500, 10_000)
        const timedOut = wallElapsed >= maxWallMs
        let progress = 1
        if (!timedOut) {
          const effectiveElapsed = Math.max(gaitClockMs, wallElapsed)
          if (effectiveElapsed < leadMs) {
            progress = 0
          } else if (effectiveElapsed < leadMs + travelBodyMs && travelBodyMs > 0) {
            const raw = (effectiveElapsed - leadMs) / travelBodyMs
            const smooth = raw * raw * (3 - 2 * raw)
            const gaitWave = 0.035 * Math.sin(gaitPhase * Math.PI * 2) * Math.sin(raw * Math.PI)
            progress = Math.max(maxProgress, Math.min(1, smooth + gaitWave))
          }
        }
        maxProgress = Math.max(maxProgress, progress)
        const nextX = fromX + (toX - fromX) * progress
        const nextY = fromY + (toY - fromY) * progress
        moveWindow(shape, nextX, nextY, motion.width, motion.height, true)
        publishMotion()
        if (timedOut || progress >= 1) {
          finishSegment()
          return
        }
        shape.motionFrame = view.requestAnimationFrame(step)
      }
      shape.motionFrame = view.requestAnimationFrame(step)
    }

    runSegment(originX, originY, clampedToX, clampedToY, false)
    return true
  }

  const returnHome = (shape: TShape): void => {
    const home = shape.behavior.home
    const normalScreen = getNormalScreen()
    const normalWindow = getNormalWindow()
    let x = normalScreen.x
    let y = normalScreen.y
    if (home !== undefined) {
      const areas = workAreas()
      const panels = displayPanels()
      const centerX = normalScreen.x + normalWindow.width / 2
      const centerY = normalScreen.y + normalWindow.height / 2
      const hit = indexAtPoint(panels, centerX, centerY)
      const area = areas[hit >= 0 ? hit : nearestIndex(panels, centerX, centerY)]
      if (area !== undefined) {
        const maxX = Math.max(area.x, area.x + area.width - normalWindow.width)
        const maxY = Math.max(area.y, area.y + area.height - normalWindow.height)
        x = home.anchor.endsWith('right') ? maxX - home.offsetX : area.x + home.offsetX
        y = home.anchor.startsWith('bottom') ? maxY - home.offsetY : area.y + home.offsetY
        x = Math.max(area.x, Math.min(maxX, x))
        y = Math.max(area.y, Math.min(maxY, y))
      }
    }
    stopMotion(shape)
    moveWindow(shape, x, y, normalWindow.width, normalWindow.height)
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
    if (shape.behavior.switches.lockScreen) {
      const areas = workAreas()
      const startX = motion.startWindowX + motion.width / 2
      const startY = motion.startWindowY + motion.height / 2
      const index = indexAtPoint(areas, startX, startY)
      const area = areas[index >= 0 ? index : nearestIndex(areas, startX, startY)]
      if (area !== undefined) {
        const right = area.x + area.width - motion.width
        const bottom = area.y + area.height - motion.height
        x = Math.max(area.x, Math.min(x, right))
        y = Math.max(area.y, Math.min(y, bottom))
        targetX = Math.max(area.x, Math.min(targetX, right))
        targetY = Math.max(area.y, Math.min(targetY, bottom))
      }
    }
    const follow = immediate ? 1 : -Math.expm1(-(24 + 48 * shape.behavior.physics.force) * dt)
    x += (targetX - x) * follow
    y += (targetY - y) * follow
    const settled = Math.round(x) === Math.round(targetX) && Math.round(y) === Math.round(targetY)
    if (settled) { x = targetX; y = targetY }
    const moved = Math.round(x) !== Math.round(motion.x) || Math.round(y) !== Math.round(motion.y)
    motion.vx = dt > 0 ? (x - motion.x) / dt : 0
    motion.vy = dt > 0 ? (y - motion.y) / dt : 0
    motion.x = x
    motion.y = y
    if (moved) {
      motion.pendingTransientCommit = !settled
      moveWindow(shape, x, y, motion.width, motion.height, !settled)
    }
    if (motion.dragging) {
      const targetTiltDeg = Math.max(-14, Math.min(14, motion.vx / 140))
      const tiltAlpha = immediate ? 1 : 1 - Math.exp(-dt / 0.055)
      motion.tiltDeg += (targetTiltDeg - motion.tiltDeg) * tiltAlpha
      const visualTiltDeg = motion.tiltDeg * (shape.facing === 'right' ? -1 : 1)
      shape.squashLayer.style.transformOrigin = '50% 20%'
      shape.squashLayer.style.transform = Math.abs(visualTiltDeg) > 0.05 ? `rotateZ(${visualTiltDeg.toFixed(2)}deg)` : ''
      if (motion.sling && setSlingshotLine !== undefined) {
        const box = bodyBox(shape)
        const vp = getViewport?.() ?? { x: 0, y: 0 }
        const curCenterX = motion.x + box.offsetX + box.width / 2
        const curCenterY = motion.y + box.offsetY + box.height / 2
        const pullDist = Math.hypot(curCenterX - motion.anchorX, curCenterY - motion.anchorY)
        setSlingshotLine({
          anchorX: motion.anchorX - vp.x,
          anchorY: motion.anchorY - vp.y,
          currentX: curCenterX - vp.x,
          currentY: curCenterY - vp.y,
          power: slingshotPower(pullDist, box.width),
        })
      }
    }
    publishMotion()
    const tiltSettled = !motion.dragging || Math.abs(motion.tiltDeg) < 0.08
    if (!settled || !tiltSettled) {
      shape.motionFrame = view.requestAnimationFrame((time) => { dragStep(shape, motion, time) })
    }
  }

  const finishDrag = (shape: TShape, cancelled: boolean, clearDragPointer: () => void): void => {
    const motion = dragMotion()
    if (motion === undefined) return
    const wasDragging = motion.dragging
    const preservedClipCommandId = motion.clipCommandId
    const now = performance.now()
    if (wasDragging && !cancelled && shape.motionFrame !== undefined) {
      cancelMotionFrame(shape)
      dragStep(shape, motion, now, true)
    }
    const commitDragPlacementIfNeeded = (): void => {
      if (motion.pendingTransientCommit === true) {
        motion.pendingTransientCommit = false
        moveWindow(shape, motion.x, motion.y, motion.width, motion.height, false)
      }
    }
    if (!wasDragging) {
      commitDragPlacementIfNeeded()
      stopMotion(shape)
      if (motion.pointerId !== undefined && typeof body.hasPointerCapture === 'function' && body.hasPointerCapture(motion.pointerId)) {
        try { body.releasePointerCapture(motion.pointerId) } catch { /* 已由系统释放。 */ }
      }
      clearDragPointer()
      syncInput()
      return
    }
    shape.justDraggedUntil = now + JUST_DRAGGED_MS
    if (cancelled) {
      commitDragPlacementIfNeeded()
      stopMotion(shape)
      if (motion.pointerId !== undefined && typeof body.hasPointerCapture === 'function' && body.hasPointerCapture(motion.pointerId)) {
        try { body.releasePointerCapture(motion.pointerId) } catch { /* 已由系统释放。 */ }
      }
      clearDragPointer()
      syncInput()
      resumeAfterMotion(shape)
      return
    }
    let velocity: { vx: number; vy: number } | null
    const physics = toPhysicsParams(shape.behavior.physics)
    if (motion.sling) {
      const box = bodyBox(shape)
      const centerX = motion.x + box.offsetX + box.width / 2
      const centerY = motion.y + box.offsetY + box.height / 2
      const pullX = centerX - motion.anchorX
      const pullY = centerY - motion.anchorY
      const distance = Math.hypot(pullX, pullY)
      const power = slingshotPower(distance, box.width)
      velocity = slingshotVelocity(pullAngle(pullX, pullY), power, physics.throwPower)
      console.log(
        `[avenlo-pet] sling dist=${Math.round(distance)} power=${power.toFixed(2)} vx=${Math.round(velocity.vx)} vy=${Math.round(velocity.vy)}`,
      )
    } else {
      velocity = estimateReleaseVelocity(motion.trail, now, physics)
      if (velocity !== null) {
        console.log(
          `[avenlo-pet] release vx=${Math.round(velocity.vx)} vy=${Math.round(velocity.vy)} |v|=${Math.round(Math.hypot(velocity.vx, velocity.vy))}`,
        )
      } else console.log('[avenlo-pet] release place')
    }
    const canLaunch = velocity !== null && Math.hypot(velocity.vx, velocity.vy) >= 1
    if (canLaunch && velocity !== null) {
      cancelMotionFrame(shape)
      shape.motion = undefined
      clearDragTilt(shape, true)
      setSlingshotLine?.(null)
      if (motion.pointerId !== undefined && typeof body.hasPointerCapture === 'function' && body.hasPointerCapture(motion.pointerId)) {
        try { body.releasePointerCapture(motion.pointerId) } catch { /* 已由系统释放。 */ }
      }
      clearDragPointer()
      if (startFlight(shape, velocity.vx, velocity.vy, { x: motion.x, y: motion.y }, preservedClipCommandId)) {
        syncInput()
        return
      }
      if (preservedClipCommandId !== undefined && preservedClipCommandId === shape.ambient) {
        stopAmbient(shape)
        if (shape === getCurrent()) delete container.dataset.petAction
      }
      publishMotion()
      syncInput()
      resumeAfterMotion(shape)
      return
    }
    commitDragPlacementIfNeeded()
    stopMotion(shape)
    if (motion.pointerId !== undefined && typeof body.hasPointerCapture === 'function' && body.hasPointerCapture(motion.pointerId)) {
      try { body.releasePointerCapture(motion.pointerId) } catch { /* 已由系统释放。 */ }
    }
    clearDragPointer()
    syncInput()
    resumeAfterMotion(shape)
  }

  const beginDragPress = (shape: TShape, event: MouseEvent, onPointerCaptured: (id: number) => void): void => {
    if (shape.motion !== undefined) stopMotion(shape)
    const now = performance.now()
    const sling = now - shape.lastPressAt < SLINGSHOT_DOUBLE_MS
    shape.lastPressAt = sling ? 0 : now
    const metrics = bodyBox(shape)
    const currentScreen = getCurrentScreen?.() ?? getNormalScreen()
    const normalWindow = getNormalWindow()
    const pointerId = 'pointerId' in event && typeof event.pointerId === 'number' ? event.pointerId : undefined
    const motion: Motion = {
      kind: 'drag', dragging: false, clipCommandId: undefined, startScreenX: event.screenX, startScreenY: event.screenY,
      startWindowX: currentScreen.x, startWindowY: currentScreen.y, x: currentScreen.x, y: currentScreen.y,
      targetX: currentScreen.x, targetY: currentScreen.y, vx: 0, vy: 0, tiltDeg: 0, last: now, trail: [],
      sling, anchorX: currentScreen.x + metrics.offsetX + metrics.width / 2,
      anchorY: currentScreen.y + metrics.offsetY + metrics.height / 2,
      pointerId, width: normalWindow.width, height: normalWindow.height,
    }
    shape.motion = motion
    publishMotion()
    if (pointerId !== undefined && typeof body.setPointerCapture === 'function') {
      try {
        body.setPointerCapture(pointerId)
        onPointerCaptured(pointerId)
      } catch { /* 合成事件没有活动指针；拖动仍由 view 的 pointermove 提供。 */ }
    }
  }

  const stepDragPointerMove = (shape: TShape, motion: Extract<Motion, { kind: 'drag' }>, event: MouseEvent): void => {
    const now = performance.now()
    const dx = event.screenX - motion.startScreenX
    const dy = event.screenY - motion.startScreenY
    if (!motion.dragging) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return
      motion.dragging = true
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
      publishMotion()
      motion.last = now
      syncInput()
    }
    motion.trail.push({ t: now, x: event.screenX, y: event.screenY })
    motion.trail = trimTrail(motion.trail, now)
    motion.targetX = motion.startWindowX + dx
    motion.targetY = motion.startWindowY + dy
    if (shape.motionFrame === undefined) shape.motionFrame = view.requestAnimationFrame((time) => { dragStep(shape, motion, time) })
  }

  return {
    clearTimers,
    publishMotion,
    cancelMotionFrame,
    stopMotion,
    stopMoveOnly,
    moveWindow,
    bodyBox,
    displayPanels,
    motionSpace,
    startSquash,
    startFlight,
    startMove,
    startWalkTo,
    returnHome,
    dragMotion,
    finishDrag,
    beginDragPress,
    stepDragPointerMove,
  }
}
