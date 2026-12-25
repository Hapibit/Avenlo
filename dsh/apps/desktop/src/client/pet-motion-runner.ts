/**
 * Physics flight, screen-bound drag/slingshot, ambient walk movement, landing
 * squash animation, and home reset runner extracted from `pet-document.ts`.
 */
import type { PetActionMeta, PetFrequency, PetMovement, PetPhysics, PetProfile } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetDesktopDisplay } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { chooseDrag } from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/schedule.ts'
import type { PetAffectReaction } from './pet-affect.ts'
import {
  clamp,
  pickDefined,
  pickWorkArea,
  prefersReducedMotion,
  requireItem,
  round4,
  runPetClientBestEffort,
  setShapeFacing,
} from './pet-document-types.ts'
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
  throwSpace,
  throwStepRegion,
  throwSubsteps,
  toPhysicsParams,
  trimTrail,
  type DragSample,
  type Rect,
  type ThrowHit,
  type ThrowSpace,
} from './pet-motion/index.ts'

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
    bodyMetrics?: BodyBox
    lockArea?: Rect | undefined
    lockDisplays?: readonly PetDesktopDisplay[]
    tiltOriginSet?: boolean
    lastTiltTransform?: string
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
  readonly applyAffectReaction: (shape: TShape, reaction: PetAffectReaction, options?: { readonly skipClip?: boolean }) => void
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
  readonly positionAnchor?: (x: number, y: number) => void
  readonly syncInput: () => void
  readonly onDragActivated?: () => void
}

const SQUASH_ORIGINS: Readonly<Record<'floor' | 'ceiling' | 'left' | 'right', string>> = {
  floor: '50% 100%', ceiling: '50% 0%', left: '0% 50%', right: '100% 50%',
}

const getMediaDurationMs = (video: HTMLVideoElement | null): number | undefined => (
  video !== null && Number.isFinite(video.duration) && video.duration > 0 ? video.duration * 1000 : undefined
)

export function createPetMotionRunner<TShape extends PetMotionShape>(host: PetMotionHost<TShape>) {
  const {
    view, container, body, getCurrent, getDisplays, getNormalScreen, getCurrentScreen, getNormalWindow, getViewport,
    setNormalScreen, workAreas, syncLivingRigState, stopAmbient, cancelHostCommands, playLocal, resumeWork,
    onWallImpact, applyAffectReaction, onWallImpactEmote, onBounceSound, setSlingshotLine, moveNative, syncInput,
    onDragActivated,
  } = host

  let squashTimer: ReturnType<typeof setTimeout> | undefined
  let walkReturnTimer: ReturnType<typeof setTimeout> | undefined
  let walkCancelCallback: (() => void) | undefined
  let lastDizzyBounceAt = Number.NEGATIVE_INFINITY
  let lastPublishedMotionKey: string | undefined
  const inputSync = { perf: Number.NEGATIVE_INFINITY, frame: Number.NaN, x: Number.NaN, y: Number.NaN }
  const videoListCache = new WeakMap<object, readonly HTMLVideoElement[]>()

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

  const clearTimers = (): void => {
    if (squashTimer !== undefined) { clearTimeout(squashTimer); squashTimer = undefined }
    clearWalkReturn(false)
    lastPublishedMotionKey = undefined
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

  const stopMotion = (shape: TShape): void => {
    const motion = shape.motion
    cancelMotionFrame(shape)
    clearWalkReturn(true)
    shape.motion = undefined
    if (motion?.kind === 'drag') { clearDragTilt(shape, true); setSlingshotLine?.(null) }
    if (motion && motion.kind !== 'move') clearClipAmbient(shape, motion.clipCommandId)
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
    const rx = Math.round(x), ry = Math.round(y)
    if (!transient) setNormalScreen(rx, ry)
    host.positionAnchor?.(rx, ry)
    moveNative(
      shape.appearance.generation,
      { x: rx, y: ry, width: Math.round(normalWindow.width), height: Math.round(normalWindow.height) },
      transient,
    )
  }

  const bodyBox = (shape: TShape): BodyBox => {
    const { width: wRaw, height: hRaw } = getNormalWindow()
    const width = Math.max(1, wRaw), height = Math.max(1, hRaw)
    const video = shape.element.querySelector<HTMLVideoElement>('video.is-front')
      ?? shape.element.querySelector<HTMLVideoElement>('video')
    const vw = video?.videoWidth ?? 0, vh = video?.videoHeight ?? 0
    const aspect = vw > 0 && vh > 0 ? vw / vh : 16 / 9
    let bodyWidth = width, bodyHeight = width / aspect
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
    if (prefersReducedMotion(view)) return
    shape.squashAnimation?.cancel()
    const layer = shape.squashLayer
    layer.style.transform = ''
    const visualEdge = shape.facing === 'right' ? (edge === 'left' ? 'right' : edge === 'right' ? 'left' : edge) : edge
    layer.style.transformOrigin = SQUASH_ORIGINS[visualEdge]
    if (typeof layer.animate !== 'function') return
    const horizontal = edge === 'left' || edge === 'right'
    const frames = Array.from({ length: 21 }, (_, index) => {
      const primary = squashScale(index / 20, depth)
      const secondary = 1 / Math.sqrt(Math.max(0.25, primary))
      const sx = round4(horizontal ? primary : secondary)
      const sy = round4(horizontal ? secondary : primary)
      return { transform: `scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`, offset: index / 20 }
    })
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
    if (shape.disposed || shape !== getCurrent()) return false
    const box = bodyBox(shape)
    const space = motionSpace(box)
    if (space.areas.length === 0) return false
    const normalScreen = getNormalScreen(), normalWindow = getNormalWindow()
    const x = (origin?.x ?? normalScreen.x) + box.offsetX
    const y = (origin?.y ?? normalScreen.y) + box.offsetY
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
    const step = (frameTime: number): void => {
      if (shape.disposed || shape !== getCurrent() || shape.motion !== motion) return
      shape.motionFrame = undefined
      const dt = Math.min(Math.max((frameTime - motion.last) / 1000, 0), MAX_STEP_DT)
      motion.last = frameTime
      const latestDisplays = getDisplays()
      if (latestDisplays.length === 0 || latestDisplays !== cachedDisplays) {
        cachedDisplays = latestDisplays
        cachedSpace = motionSpace(motion.body)
      }
      const currentSpace = cachedSpace
      const physics = toPhysicsParams(shape.behavior.physics)
      const fallingVy = motion.vy
      const substeps = throwSubsteps(motion.vx, motion.vy, dt)
      const stepDt = dt / substeps
      let anyBounced = false, strongestHit: ThrowHit | null = null, floorImpactSpeed = 0, prevVy = motion.vy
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
        if (stepHit !== null && (strongestHit === null || stepHit.speed > strongestHit.speed)) strongestHit = stepHit
        if (result.contacts.includes('floor')) {
          floorImpactSpeed = Math.max(floorImpactSpeed, Math.abs(prevVy), stepHit?.edge === 'floor' ? stepHit.speed : 0)
        }
      }
      motion.x = result.x; motion.y = result.y; motion.vx = result.vx; motion.vy = result.vy
      if (anyBounced && shape.behavior.physics.collisionShake && strongestHit !== null && strongestHit.speed >= 500) {
        motion.shakeUntil = frameTime + 80
      }
      const shake = frameTime < motion.shakeUntil ? 3 : 0
      moveWindow(shape, motion.x - motion.body.offsetX + (Math.random() - 0.5) * shake,
        motion.y - motion.body.offsetY + (Math.random() - 0.5) * shake, motion.width, motion.height, true)
      maybeSyncMotionInput(motion.x, motion.y, frameTime)
      publishMotion()
      const screenBounds = currentSpace.bounds[result.screen] ?? currentSpace.bounds[0]
      const grounded = screenBounds !== undefined && result.y >= screenBounds.maxY - 1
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
      if (anyBounced && strongestHit !== null && strongestHit.speed >= 650 && Date.now() - lastDizzyBounceAt >= 3500) {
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
      if (result.atRest || frameTime - motion.started > 15000) {
        stopMotion(shape)
        moveWindow(shape, motion.x - motion.body.offsetX, motion.y - motion.body.offsetY, motion.width, motion.height)
        syncInput()
        console.log(`[avenlo-pet] flight rest x=${Math.round(motion.x)} y=${Math.round(motion.y)}`)
        resumeAfterMotion(shape, deferredWallReaction)
        return
      }
      shape.motionFrame = view.requestAnimationFrame(step)
    }
    shape.motionFrame = view.requestAnimationFrame(step)
    return true
  }

  const resolveActiveVideo = (shape: TShape): HTMLVideoElement | null => {
    let videos = videoListCache.get(shape)
    if (videos === undefined || videos.length === 0 || videos.some(el => !el.isConnected)) {
      videos = Array.from(shape.element.querySelectorAll<HTMLVideoElement>('video'))
      videoListCache.set(shape, videos)
    }
    let fallbackFront: HTMLVideoElement | null = null, fallbackAnySrc: HTMLVideoElement | null = null, first: HTMLVideoElement | null = null
    for (const element of videos) {
      first ??= element
      const hasSrc = element.currentSrc !== '' || (element.getAttribute('src') ?? '') !== ''
      const isFront = element.classList.contains('is-front')
      if (isFront && hasSrc) return element
      if (fallbackAnySrc === null && hasSrc) fallbackAnySrc = element
      if (fallbackFront === null && isFront) fallbackFront = element
    }
    return fallbackAnySrc ?? fallbackFront ?? first
  }

  const startMove = (shape: TShape, movement: PetMovement): void => {
    if (shape.disposed || shape !== getCurrent() || shape.sleep !== 'awake' || shape.motion !== undefined) return
    const box = bodyBox(shape), normalScreen = getNormalScreen(), normalWindow = getNormalWindow()
    const scale = box.width / PET_REF_WIDTH
    const centerX = normalScreen.x + box.offsetX + box.width / 2
    const centerY = normalScreen.y + box.offsetY + box.height / 2
    const allAreas = workAreas()
    const areas = shape.behavior.switches.lockScreen ? [requireItem(pickWorkArea(allAreas, centerX, centerY))] : allAreas
    const plan = planTravel({
      centerX, centerY, areas, bodyWidth: box.width, margin: movement.margin,
      dir: shape.facing === 'right' ? 1 : -1, minDist: movement.minDist * scale, maxDist: movement.maxDist * scale, random: Math.random,
    })
    if (plan === null) { resumeWork(shape); return }
    const nominal = Math.max(0.1, movement.leadSec + 1.5 + movement.tailSec)
    const wallStartedAt = Date.now()
    const motion: Motion = {
      kind: 'move', fromX: normalScreen.x, fromY: normalScreen.y, toX: plan.targetCenterX - box.width / 2 - box.offsetX,
      started: performance.now(), lead: movement.leadSec * 1000, tail: movement.tailSec * 1000,
      nominal: nominal * 1000, width: normalWindow.width, height: normalWindow.height,
    }
    shape.motion = motion
    resetMotionInputSync(motion.fromX, motion.fromY)
    publishMotion()
    console.log(`[avenlo-pet] move start from=${Math.round(motion.fromX)} to=${Math.round(motion.toX)}`)
    const step = (frameTime: number): void => {
      if (shape.disposed || shape !== getCurrent() || shape.motion !== motion) return
      shape.motionFrame = undefined
      const video = resolveActiveVideo(shape), mediaDuration = getMediaDurationMs(video), duration = mediaDuration ?? motion.nominal
      const wallElapsed = Math.max(Math.max(0, frameTime - motion.started), Date.now() - wallStartedAt)
      const useMedia = mediaDuration !== undefined && video !== null
        && (video.ended || (!video.paused && Number.isFinite(video.currentTime) && video.currentTime > 0))
      const elapsed = useMedia ? (video.ended ? mediaDuration : video.currentTime * 1000) : wallElapsed
      const timedOut = wallElapsed >= Math.max(duration + 1_500, motion.nominal * 2, 10_000)
      const travel = Math.max(1, duration - motion.lead - motion.tail)
      const progress = timedOut ? 1
        : elapsed < motion.lead ? 0
          : elapsed < motion.lead + travel ? (elapsed - motion.lead) / travel : 1
      const moveX = motion.fromX + (motion.toX - motion.fromX) * progress
      moveWindow(shape, moveX, motion.fromY, motion.width, motion.height, true)
      maybeSyncMotionInput(moveX, motion.fromY, frameTime)
      publishMotion()
      if (timedOut || progress >= 1 || elapsed > duration + 50) {
        stopMotion(shape)
        moveWindow(shape, motion.toX, motion.fromY, motion.width, motion.height)
        syncInput()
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
    const box = bodyBox(shape), normalScreen = getNormalScreen(), normalWindow = getNormalWindow()
    const area = pickWorkArea(workAreas(), target.x, target.y)
    const rawToX = target.x - box.width / 2 - box.offsetX, rawToY = target.y - box.height / 2 - box.offsetY
    const clampedToX = area ? clamp(rawToX, area.x - box.offsetX, area.x + area.width - box.width - box.offsetX) : rawToX
    const clampedToY = area ? clamp(rawToY, area.y - box.offsetY, area.y + area.height - box.height - box.offsetY) : rawToY
    const originX = normalScreen.x, originY = normalScreen.y

    const runSegment = (fromX: number, fromY: number, toX: number, toY: number, returning: boolean): void => {
      if (shape.disposed || shape !== getCurrent() || shape.sleep !== 'awake') return
      if (Math.abs(toX - fromX) > 4) setShapeFacing(shape, toX - fromX > 0 ? 'right' : 'left')
      const clipCommandId = target.onStartClip?.(returning)
      const dist = Math.hypot(toX - fromX, toY - fromY)
      const leadMs = Math.max(0, (target.leadSec ?? 0) * 1000), tailMs = Math.max(0, (target.tailSec ?? 0) * 1000)
      const travelBodyMs = dist < 1 ? 0 : clamp(Math.round((dist / 240) * 1000), 450, 4500)
      const durationMs = Math.max(1, leadMs + travelBodyMs + tailMs)
      const wallStartedAt = Date.now()
      let lastWallAt = wallStartedAt, lastVideoSec: number | undefined, gaitClockMs = 0, maxProgress = 0
      walkCancelCallback = target.onCancel
      const motion: Motion = pickDefined({
        kind: 'walk-to' as const, fromX, fromY, toX, toY, originX, originY, started: performance.now(),
        durationMs, width: normalWindow.width, height: normalWindow.height, returning,
        taskId: target.taskId, priority: target.priority, clipCommandId,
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
        syncInput()
        if (!returning) {
          target.onArrive?.()
          if (target.returnAfterMs !== undefined && target.returnAfterMs > 0 && !shape.disposed && shape === getCurrent()) {
            walkCancelCallback = target.onCancel
            walkReturnTimer = setTimeout(() => {
              walkReturnTimer = undefined
              if (shape.disposed || shape !== getCurrent() || shape.sleep !== 'awake' || shape.motion !== undefined) {
                const cb = walkCancelCallback; walkCancelCallback = undefined; cb?.(); return
              }
              runSegment(toX, toY, originX, originY, true)
            }, target.returnAfterMs)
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
        const nowWall = Date.now(), wallDt = clamp(nowWall - lastWallAt, 0, 100)
        lastWallAt = nowWall
        const wallElapsed = Math.max(frameTime - motion.started, nowWall - wallStartedAt)
        const video = resolveActiveVideo(shape), mediaDuration = getMediaDurationMs(video)
        const playing = video !== null && mediaDuration !== undefined && !video.paused
          && Number.isFinite(video.currentTime) && video.currentTime > 0
        if (playing) {
          const curSec = video.currentTime
          const deltaMs = lastVideoSec === undefined ? wallDt
            : curSec >= lastVideoSec ? (curSec - lastVideoSec) * 1000
              : Math.max(0, mediaDuration - lastVideoSec * 1000 + curSec * 1000)
          gaitClockMs += Math.min(250, deltaMs > 0 ? deltaMs : wallDt)
          lastVideoSec = curSec
        } else { lastVideoSec = undefined; gaitClockMs += wallDt }
        const cycleMs = mediaDuration ?? 900
        const gaitPhase = ((playing ? video.currentTime * 1000 : gaitClockMs) % cycleMs) / cycleMs
        const timedOut = wallElapsed >= Math.max(durationMs + 1_500, 10_000)
        let progress = 1
        if (!timedOut) {
          const effectiveElapsed = Math.max(gaitClockMs, wallElapsed)
          if (effectiveElapsed < leadMs) progress = 0
          else if (effectiveElapsed < leadMs + travelBodyMs && travelBodyMs > 0) {
            const raw = (effectiveElapsed - leadMs) / travelBodyMs
            const smooth = raw * raw * (3 - 2 * raw)
            progress = clamp(smooth + 0.035 * Math.sin(gaitPhase * Math.PI * 2) * Math.sin(raw * Math.PI), maxProgress, 1)
          }
        }
        maxProgress = Math.max(maxProgress, progress)
        const walkX = fromX + (toX - fromX) * progress
        const walkY = fromY + (toY - fromY) * progress
        moveWindow(shape, walkX, walkY, motion.width, motion.height, true)
        maybeSyncMotionInput(walkX, walkY, frameTime)
        publishMotion()
        if (timedOut || progress >= 1) { finishSegment(); return }
        shape.motionFrame = view.requestAnimationFrame(step)
      }
      shape.motionFrame = view.requestAnimationFrame(step)
    }

    runSegment(originX, originY, clampedToX, clampedToY, false)
    return true
  }

  const returnHome = (shape: TShape): void => {
    const home = shape.behavior.home, normalScreen = getNormalScreen(), normalWindow = getNormalWindow()
    let x = normalScreen.x, y = normalScreen.y
    if (home !== undefined) {
      const areas = workAreas(), panels = displayPanels()
      const cx = normalScreen.x + normalWindow.width / 2, cy = normalScreen.y + normalWindow.height / 2
      const hit = indexAtPoint(panels, cx, cy)
      const area = areas[hit >= 0 ? hit : nearestIndex(panels, cx, cy)]
      if (area !== undefined) {
        const maxX = Math.max(area.x, area.x + area.width - normalWindow.width)
        const maxY = Math.max(area.y, area.y + area.height - normalWindow.height)
        x = clamp(home.anchor.endsWith('right') ? maxX - home.offsetX : area.x + home.offsetX, area.x, maxX)
        y = clamp(home.anchor.startsWith('bottom') ? maxY - home.offsetY : area.y + home.offsetY, area.y, maxY)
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
      const latestDisplays = getDisplays()
      if (motion.lockDisplays !== latestDisplays || latestDisplays.length === 0) {
        motion.lockDisplays = latestDisplays
        motion.lockArea = pickWorkArea(workAreas(), motion.startWindowX + motion.width / 2, motion.startWindowY + motion.height / 2)
      }
      const area = motion.lockArea
      if (area !== undefined) {
        const right = area.x + area.width - motion.width, bottom = area.y + area.height - motion.height
        x = clamp(x, area.x, right); y = clamp(y, area.y, bottom)
        targetX = clamp(targetX, area.x, right); targetY = clamp(targetY, area.y, bottom)
      }
    }
    const follow = immediate ? 1 : -Math.expm1(-(24 + 48 * shape.behavior.physics.force) * dt)
    x += (targetX - x) * follow; y += (targetY - y) * follow
    const settled = Math.round(x) === Math.round(targetX) && Math.round(y) === Math.round(targetY)
    if (settled) { x = targetX; y = targetY }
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
      stopMotion(shape); releasePointerCapture(); clearDragPointer(); syncInput()
      if (shouldResume) resumeAfterMotion(shape)
    }
    if (!wasDragging) { finalize(false); return }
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
      cancelMotionFrame(shape); shape.motion = undefined; clearDragTilt(shape, true); setSlingshotLine?.(null)
      releasePointerCapture(); clearDragPointer()
      if (startFlight(shape, velocity.vx, velocity.vy, { x: motion.x, y: motion.y }, preservedClipCommandId)) {
        syncInput(); return
      }
      commitRestingPosition(true)
      clearClipAmbient(shape, preservedClipCommandId)
      publishMotion(); syncInput(); resumeAfterMotion(shape)
      return
    }
    finalize(true)
  }

  const beginDragPress = (shape: TShape, event: MouseEvent, onPointerCaptured: (id: number) => void): void => {
    if (shape.motion !== undefined) stopMotion(shape)
    const now = performance.now(), sling = now - shape.lastPressAt < SLINGSHOT_DOUBLE_MS
    shape.lastPressAt = sling ? 0 : now
    const metrics = bodyBox(shape), currentScreen = getCurrentScreen?.() ?? getNormalScreen(), normalWindow = getNormalWindow()
    const pointerId = 'pointerId' in event && typeof event.pointerId === 'number' ? event.pointerId : undefined
    shape.motion = {
      kind: 'drag', dragging: false, clipCommandId: undefined, startScreenX: event.screenX, startScreenY: event.screenY,
      startWindowX: currentScreen.x, startWindowY: currentScreen.y, x: currentScreen.x, y: currentScreen.y,
      targetX: currentScreen.x, targetY: currentScreen.y, vx: 0, vy: 0, tiltDeg: 0, last: now, trail: [],
      sling, anchorX: currentScreen.x + metrics.offsetX + metrics.width / 2,
      anchorY: currentScreen.y + metrics.offsetY + metrics.height / 2, pointerId, width: normalWindow.width, height: normalWindow.height,
      bodyMetrics: metrics,
    }
    publishMotion()
    if (pointerId !== undefined && typeof body.setPointerCapture === 'function') {
      runPetClientBestEffort('motion-set-pointer-capture', () => { body.setPointerCapture(pointerId); onPointerCaptured(pointerId) })
    }
  }

  const stepDragPointerMove = (shape: TShape, motion: Extract<Motion, { kind: 'drag' }>, event: MouseEvent): void => {
    const now = performance.now(), dx = event.screenX - motion.startScreenX, dy = event.screenY - motion.startScreenY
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
      publishMotion(); motion.last = now; syncInput()
    }
    motion.trail.push({ t: now, x: event.screenX, y: event.screenY })
    motion.trail = trimTrail(motion.trail, now)
    motion.targetX = motion.startWindowX + dx; motion.targetY = motion.startWindowY + dy
    if (shape.motionFrame === undefined) {
      if (now - motion.last > 32) motion.last = now - 16.67
      shape.motionFrame = view.requestAnimationFrame((time) => { dragStep(shape, motion, time) })
    }
  }

  return {
    clearTimers, publishMotion, cancelMotionFrame, stopMotion, stopMoveOnly, moveWindow, bodyBox,
    displayPanels, motionSpace, startSquash, startFlight, startMove, startWalkTo, returnHome,
    dragMotion, finishDrag, beginDragPress, stepDragPointerMove,
  }
}
