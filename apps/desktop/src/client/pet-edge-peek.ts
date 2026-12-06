/**
 * 边缘探头 6 态状态机（移植自 `dsh-pet-indesktop/pet/edge_probe.py` 与 `window_effects.py`）：
 * `NORMAL` / `PROBED` / `PEEK_ENTER` / `PEEKING` / `PEEK_EXIT` / `SUPPRESSED`。
 * 使用 ±45° 旋转投影宽度作为分母，按 0.55（常驻探头）与 1（点击拉直）曝光比例定位窗口 X。
 */
import type { Rect } from './pet-motion/types.ts'

export const EDGE_PROBE_ANGLE = 45
export const EDGE_PEEK_EXPOSURE = 0.55
export const EDGE_ENGAGE_EXPOSURE = 1
export const EDGE_ENTER_MS = 300
export const EDGE_STRAIGHTEN_MS = 250
export const EDGE_RETURN_MS = 300
export const EDGE_IDLE_MS = 5000

export type PetEdgePeekState =
  | 'NORMAL'
  | 'PROBED'
  | 'PEEK_ENTER'
  | 'PEEKING'
  | 'PEEK_EXIT'
  | 'SUPPRESSED'

export type PetEdgeSide = 'left' | 'right'

export interface PetEdgePeekPose {
  readonly state: PetEdgePeekState
  readonly side: PetEdgeSide | null
  readonly angleDeg: number
  readonly exposure: number
  readonly windowX?: number
}

export interface PetEdgeEvaluateInput {
  readonly windowX: number
  readonly windowY: number
  readonly windowWidth: number
  readonly windowHeight: number
  readonly bodyLocal: Rect
  readonly workArea: Rect
  /** Optional sibling monitor rects so interior shared seams between monitors do not trigger edge-peek. */
  readonly adjacentAreas?: readonly Rect[]
}

export interface PetEdgePeekOptions {
  readonly now?: () => number
  readonly requestFrame?: (callback: () => void) => number
  readonly cancelFrame?: (id: number) => void
  readonly onPose?: (pose: PetEdgePeekPose) => void
  readonly onRestore?: (restoreX: number) => void
}

export interface PetEdgePeekController {
  readonly getState: () => PetEdgePeekState
  readonly getSide: () => PetEdgeSide | null
  readonly getAngleDeg: () => number
  readonly getExposure: () => number
  readonly isEnabled: () => boolean
  readonly isActive: () => boolean
  readonly setEnabled: (enabled: boolean, side?: PetEdgeSide | 'auto') => void
  readonly setSuppressed: (suppressed: boolean) => void
  readonly evaluateEdge: (input: PetEdgeEvaluateInput) => boolean
  readonly onClick: () => boolean
  readonly onDragStarted: () => void
  readonly exit: (animate?: boolean) => void
  readonly tick: (nowMs?: number) => void
  readonly dispose: () => void
}

/** OutCubic 缓动进度，与 Qt `QEasingCurve.Type.OutCubic` 一致。 */
export function easedProgress(elapsedMs: number, durationMs: number): number {
  if (durationMs <= 0) return 1
  const raw = Math.max(0, Math.min(1, elapsedMs / durationMs))
  return 1 - (1 - raw) ** 3
}

/** 计算 `region` 绕 `pivotRect` 中心旋转 `angleDeg` 后的轴对齐包围盒（对齐整数 DIP）。 */
export function rotatedRegionBounds(region: Rect, pivotRect: Rect, angleDeg: number): Rect {
  if (Math.abs(angleDeg) < 1e-6) return { ...region }
  const cx = pivotRect.x + pivotRect.width / 2
  const cy = pivotRect.y + pivotRect.height / 2
  const rad = (angleDeg * Math.PI) / 180
  const cosA = Math.cos(rad)
  const sinA = Math.sin(rad)
  const corners: readonly (readonly [number, number])[] = [
    [region.x, region.y],
    [region.x + region.width, region.y],
    [region.x, region.y + region.height],
    [region.x + region.width, region.y + region.height],
  ]
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const [px, py] of corners) {
    const dx = px - cx
    const dy = py - cy
    const rx = cx + dx * cosA - dy * sinA
    const ry = cy + dx * sinA + dy * cosA
    minX = Math.min(minX, rx)
    maxX = Math.max(maxX, rx)
    minY = Math.min(minY, ry)
    maxY = Math.max(maxY, ry)
  }
  const alignedX = Math.floor(minX)
  const alignedY = Math.floor(minY)
  return {
    x: alignedX,
    y: alignedY,
    width: Math.max(1, Math.ceil(maxX) - alignedX),
    height: Math.max(1, Math.ceil(maxY) - alignedY),
  }
}

/** 按曝光比例计算角色贴边时的窗口 X 坐标。 */
export function probeWindowX(side: PetEdgeSide, exposure: number, visLocal: Rect, workArea: Rect): number {
  const clamped = Math.max(0, Math.min(1, exposure))
  const offscreen = (1 - clamped) * visLocal.width
  if (side === 'left') {
    return Math.round(workArea.x - offscreen - visLocal.x)
  }
  const visRight = visLocal.x + visLocal.width
  const availRight = workArea.x + workArea.width
  return Math.round(availRight + offscreen - visRight)
}

/** 检测宠物身体框是否贴近当前工作区左/右外缘（多屏时自动排除紧邻另一块显示器的内接缝）。 */
export function detectEdgeSide(
  windowPos: { readonly x: number; readonly y: number },
  bodyLocal: Rect,
  workArea: Rect,
  preferredSide: PetEdgeSide | 'auto' = 'auto',
  tolerance = 2,
  adjacentAreas?: readonly Rect[],
): PetEdgeSide | null {
  if (bodyLocal.width <= 0 || bodyLocal.height <= 0 || workArea.width <= 0) return null
  const bodyLeft = windowPos.x + bodyLocal.x
  const bodyRight = bodyLeft + bodyLocal.width
  const bodyTop = windowPos.y + bodyLocal.y
  const bodyBottom = bodyTop + bodyLocal.height
  const workRight = workArea.x + workArea.width
  const seamMargin = tolerance + 2
  const hasLeftNeighbor = adjacentAreas !== undefined && adjacentAreas.some(other => (
    other.width > 0
    && other.height > 0
    && other.x < workArea.x
    && other.x + other.width >= workArea.x - seamMargin
    && other.y < bodyBottom
    && other.y + other.height > bodyTop
  ))
  const hasRightNeighbor = adjacentAreas !== undefined && adjacentAreas.some(other => (
    other.width > 0
    && other.height > 0
    && other.x <= workRight + seamMargin
    && other.x + other.width > workRight
    && other.y < bodyBottom
    && other.y + other.height > bodyTop
  ))
  const atLeft = !hasLeftNeighbor && bodyLeft <= workArea.x + tolerance
  const atRight = !hasRightNeighbor && bodyRight >= workRight - tolerance
  if (preferredSide === 'left') return atLeft ? 'left' : null
  if (preferredSide === 'right') return atRight ? 'right' : null
  if (atLeft) return 'left'
  if (atRight) return 'right'
  return null
}

type ActiveTransitionKind = 'enter' | 'engage' | 'leave'

interface FrozenSnapshot {
  readonly state: Exclude<PetEdgePeekState, 'NORMAL' | 'SUPPRESSED'>
  readonly transitionKind: ActiveTransitionKind
  readonly pausedAtMs: number
  readonly idleRemainingMs: number
}

export function createPetEdgePeekController(options: PetEdgePeekOptions = {}): PetEdgePeekController {
  const now = options.now ?? (() => performance.now())
  const scheduleFrame = options.requestFrame ?? (cb => globalThis.setTimeout(cb, 16))
  const cancelScheduledFrame = options.cancelFrame ?? ((id) => { globalThis.clearTimeout(id) })

  let enabled = false
  let preferredSide: PetEdgeSide | 'auto' = 'auto'
  let state: PetEdgePeekState = 'NORMAL'
  let suppressedFlag = false
  let side: PetEdgeSide | null = null
  let angleDeg = 0
  let exposure = 1
  let restoreX: number | undefined
  let visLocal: Rect | undefined
  let pivotRect: Rect | undefined
  let workArea: Rect | undefined
  let transitionKind: ActiveTransitionKind = 'enter'
  let transitionStartMs = 0
  let transitionDurationMs = 0
  let fromAngle = 0
  let toAngle = 0
  let fromExposure = 1
  let toExposure = 1
  let engageHolding = false
  let idleRemainingMs = 0
  let lastTickMs = 0
  let frameHandle: number | undefined
  let frozen: FrozenSnapshot | undefined
  let disposed = false

  const stopLoop = (): void => {
    if (frameHandle !== undefined) {
      cancelScheduledFrame(frameHandle)
      frameHandle = undefined
    }
  }

  const ensureLoop = (): void => {
    if (disposed || frameHandle !== undefined) return
    if (state === 'PROBED' || state === 'PEEK_ENTER' || state === 'PEEK_EXIT') {
      frameHandle = scheduleFrame(() => {
        frameHandle = undefined
        tick()
      })
    }
  }

  const computeCurrentWindowX = (): number | undefined => {
    if (side === null || visLocal === undefined || pivotRect === undefined || workArea === undefined) return undefined
    const projected = rotatedRegionBounds(visLocal, pivotRect, angleDeg)
    return probeWindowX(side, exposure, projected, workArea)
  }

  const emitPose = (includeWindowX = true): void => {
    const windowX = includeWindowX ? computeCurrentWindowX() : undefined
    options.onPose?.({
      state,
      side,
      angleDeg,
      exposure,
      ...(windowX === undefined ? {} : { windowX }),
    })
  }

  const resetToNormal = (restorePosition: boolean): void => {
    stopLoop()
    const prevRestoreX = restoreX
    const wasActive = state !== 'NORMAL'
    state = 'NORMAL'
    side = null
    angleDeg = 0
    exposure = 1
    engageHolding = false
    idleRemainingMs = 0
    frozen = undefined
    visLocal = undefined
    pivotRect = undefined
    restoreX = undefined
    if (wasActive) {
      options.onPose?.({
        state: 'NORMAL',
        side: null,
        angleDeg: 0,
        exposure: 1,
        ...(restorePosition && prevRestoreX !== undefined ? { windowX: prevRestoreX } : {}),
      })
      if (restorePosition && prevRestoreX !== undefined) {
        options.onRestore?.(prevRestoreX)
      }
    }
  }

  const beginTransition = (
    nextState: 'PEEK_ENTER' | 'PEEK_EXIT',
    kind: ActiveTransitionKind,
    durationMs: number,
    targetAngle: number,
    targetExposure: number,
    currentMs: number,
  ): void => {
    state = nextState
    transitionKind = kind
    engageHolding = false
    transitionStartMs = currentMs
    lastTickMs = currentMs
    transitionDurationMs = durationMs
    fromAngle = angleDeg
    toAngle = targetAngle
    fromExposure = exposure
    toExposure = targetExposure
    ensureLoop()
  }

  const tick = (nowMs?: number): void => {
    if (disposed || state === 'NORMAL' || state === 'SUPPRESSED' || state === 'PEEKING') return
    const currentMs = nowMs ?? now()

    if (state === 'PROBED') {
      if (side === null) {
        resetToNormal(false)
        return
      }
      const sign = side === 'left' ? 1 : -1
      beginTransition('PEEK_ENTER', 'enter', EDGE_ENTER_MS, sign * EDGE_PROBE_ANGLE, EDGE_PEEK_EXPOSURE, currentMs)
      emitPose(true)
      return
    }

    if (state === 'PEEK_EXIT' && engageHolding) {
      const dt = Math.max(0, currentMs - lastTickMs)
      lastTickMs = currentMs
      idleRemainingMs = Math.max(0, idleRemainingMs - dt)
      if (idleRemainingMs <= 0 && side !== null) {
        const sign = side === 'left' ? 1 : -1
        beginTransition('PEEK_ENTER', 'enter', EDGE_ENTER_MS, sign * EDGE_PROBE_ANGLE, EDGE_PEEK_EXPOSURE, currentMs)
        emitPose(true)
        return
      }
      ensureLoop()
      return
    }

    const elapsedMs = Math.max(0, currentMs - transitionStartMs)
    const progress = easedProgress(elapsedMs, transitionDurationMs)
    angleDeg = fromAngle + (toAngle - fromAngle) * progress
    exposure = fromExposure + (toExposure - fromExposure) * progress
    emitPose(true)

    if (progress < 1) {
      ensureLoop()
      return
    }

    if (state === 'PEEK_ENTER') {
      state = 'PEEKING'
      stopLoop()
      emitPose(true)
      return
    }

    if (transitionKind === 'engage') {
      engageHolding = true
      idleRemainingMs = EDGE_IDLE_MS
      lastTickMs = currentMs
      ensureLoop()
      return
    }
    resetToNormal(true)
  }

  const setEnabled = (nextEnabled: boolean, nextSide?: PetEdgeSide | 'auto'): void => {
    if (disposed) return
    if (nextSide !== undefined) preferredSide = nextSide
    if (enabled === nextEnabled) return
    enabled = nextEnabled
    if (!enabled) {
      resetToNormal(true)
    }
  }

  const setSuppressed = (nextSuppressed: boolean): void => {
    if (disposed || suppressedFlag === nextSuppressed) return
    suppressedFlag = nextSuppressed
    if (nextSuppressed) {
      if (state === 'NORMAL' || state === 'SUPPRESSED') return
      stopLoop()
      frozen = {
        state,
        transitionKind,
        pausedAtMs: now(),
        idleRemainingMs,
      }
      state = 'SUPPRESSED'
      angleDeg = 0
      exposure = 1
      options.onPose?.({
        state: 'SUPPRESSED',
        side,
        angleDeg: 0,
        exposure: 1,
        ...(restoreX === undefined ? {} : { windowX: restoreX }),
      })
      return
    }
    if (state !== 'SUPPRESSED') return
    if (!enabled || frozen === undefined || side === null) {
      resetToNormal(false)
      return
    }
    const snap = frozen
    frozen = undefined
    const resumedAt = now()
    if (snap.state === 'PEEKING') {
      const sign = side === 'left' ? 1 : -1
      state = 'PEEKING'
      angleDeg = sign * EDGE_PROBE_ANGLE
      exposure = EDGE_PEEK_EXPOSURE
      emitPose(true)
      return
    }
    if (snap.state === 'PEEK_EXIT' && snap.transitionKind === 'engage' && engageHolding) {
      state = 'PEEK_EXIT'
      angleDeg = 0
      exposure = EDGE_ENGAGE_EXPOSURE
      idleRemainingMs = snap.idleRemainingMs
      lastTickMs = resumedAt
      ensureLoop()
      emitPose(true)
      return
    }
    const elapsedBeforePause = Math.max(0, snap.pausedAtMs - transitionStartMs)
    transitionStartMs = resumedAt - elapsedBeforePause
    lastTickMs = resumedAt
    state = snap.state
    ensureLoop()
  }

  const evaluateEdge = (input: PetEdgeEvaluateInput): boolean => {
    if (disposed || !enabled || suppressedFlag || state !== 'NORMAL') return false
    const detected = detectEdgeSide(
      { x: input.windowX, y: input.windowY },
      input.bodyLocal,
      input.workArea,
      preferredSide,
      2,
      input.adjacentAreas,
    )
    if (detected === null) return false
    side = detected
    restoreX = input.windowX
    visLocal = { ...input.bodyLocal }
    pivotRect = { x: 0, y: 0, width: input.windowWidth, height: input.windowHeight }
    workArea = { ...input.workArea }
    angleDeg = 0
    exposure = 1
    engageHolding = false
    idleRemainingMs = 0
    state = 'PROBED'
    emitPose(false)
    ensureLoop()
    return true
  }

  const onClick = (): boolean => {
    if (disposed || suppressedFlag || side === null) return false
    const currentMs = now()
    if (state === 'PEEKING' || (state === 'PEEK_EXIT' && transitionKind === 'leave')) {
      beginTransition('PEEK_EXIT', 'engage', EDGE_STRAIGHTEN_MS, 0, EDGE_ENGAGE_EXPOSURE, currentMs)
      emitPose(true)
      return true
    }
    if (state === 'PEEK_EXIT' && transitionKind === 'engage') {
      if (engageHolding) {
        idleRemainingMs = EDGE_IDLE_MS
        lastTickMs = currentMs
      }
      return true
    }
    return false
  }

  const onDragStarted = (): void => {
    if (disposed || state === 'NORMAL') return
    resetToNormal(false)
  }

  const exit = (animate = true): void => {
    if (disposed || state === 'NORMAL') return
    if (!animate || state === 'SUPPRESSED' || state === 'PROBED') {
      resetToNormal(true)
      return
    }
    beginTransition('PEEK_EXIT', 'leave', EDGE_RETURN_MS, 0, 1, now())
    emitPose(true)
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    stopLoop()
    frozen = undefined
    state = 'NORMAL'
    side = null
    angleDeg = 0
    exposure = 1
  }

  return {
    getState: () => state,
    getSide: () => side,
    getAngleDeg: () => angleDeg,
    getExposure: () => exposure,
    isEnabled: () => enabled,
    isActive: () => state !== 'NORMAL',
    setEnabled,
    setSuppressed,
    evaluateEdge,
    onClick,
    onDragStarted,
    exit,
    tick,
    dispose,
  }
}
