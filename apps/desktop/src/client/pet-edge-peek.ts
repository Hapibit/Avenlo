/**
 * 边缘探头 6 态状态机（移植自 `dsh-pet-indesktop/pet/edge_probe.py` 与 `window_effects.py`）：
 * `NORMAL` / `PROBED` / `PEEK_ENTER` / `PEEKING` / `PEEK_EXIT` / `SUPPRESSED`。
 * 使用 ±45° 旋转投影宽度作为分母，按 0.55（常驻探头）与 1（点击拉直）曝光比例定位窗口 X。
 */
import type { Rect } from './pet-motion/types.ts'
import { clamp, pickDefined, prefersReducedMotion } from './pet-document-types.ts'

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
  readonly prefersReducedMotion?: () => boolean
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
  return 1 - (1 - clamp(elapsedMs / durationMs, 0, 1)) ** 3
}

/** 计算 `region` 绕 `pivotRect` 中心旋转 `angleDeg` 后的轴对齐包围盒（对齐整数 DIP）。 */
export function rotatedRegionBounds(region: Rect, pivotRect: Rect, angleDeg: number): Rect {
  if (Math.abs(angleDeg) < 1e-6) return { ...region }
  const cx = pivotRect.x + pivotRect.width / 2
  const cy = pivotRect.y + pivotRect.height / 2
  const rad = (angleDeg * Math.PI) / 180
  const cosA = Math.cos(rad)
  const sinA = Math.sin(rad)
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const px of [region.x, region.x + region.width]) {
    for (const py of [region.y, region.y + region.height]) {
      const dx = px - cx
      const dy = py - cy
      const rx = cx + dx * cosA - dy * sinA
      const ry = cy + dx * sinA + dy * cosA
      minX = Math.min(minX, rx)
      maxX = Math.max(maxX, rx)
      minY = Math.min(minY, ry)
      maxY = Math.max(maxY, ry)
    }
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
  const offscreen = (1 - clamp(exposure, 0, 1)) * visLocal.width
  return side === 'left'
    ? Math.round(workArea.x - offscreen - visLocal.x)
    : Math.round(workArea.x + workArea.width + offscreen - (visLocal.x + visLocal.width))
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
  const touchesSeam = (check: (other: Rect) => boolean): boolean =>
    adjacentAreas !== undefined && adjacentAreas.some(other =>
      other.width > 0 && other.height > 0 && other.y < bodyBottom && other.y + other.height > bodyTop && check(other))
  const atLeft = !touchesSeam(o => o.x < workArea.x && o.x + o.width >= workArea.x - seamMargin) && bodyLeft <= workArea.x + tolerance
  const atRight = !touchesSeam(o => o.x <= workRight + seamMargin && o.x + o.width > workRight) && bodyRight >= workRight - tolerance
  if (preferredSide === 'left') return atLeft ? 'left' : null
  if (preferredSide === 'right') return atRight ? 'right' : null
  return atLeft ? 'left' : atRight ? 'right' : null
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
  const isReducedMotion = (): boolean => options.prefersReducedMotion?.() ?? prefersReducedMotion(globalThis)
  const peekTargetAngle = (targetSide: PetEdgeSide): number => (
    isReducedMotion() ? 0 : (targetSide === 'left' ? 1 : -1) * EDGE_PROBE_ANGLE
  )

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
  let cancelPendingFrame: (() => void) | undefined
  let frozen: FrozenSnapshot | undefined
  let disposed = false

  const stopLoop = (): void => {
    if (cancelPendingFrame !== undefined) {
      const cancel = cancelPendingFrame
      cancelPendingFrame = undefined
      cancel()
    }
  }

  const ensureLoop = (): void => {
    if (disposed || cancelPendingFrame !== undefined) return
    if (state === 'PROBED' || state === 'PEEK_ENTER' || state === 'PEEK_EXIT') {
      const run = (): void => {
        cancelPendingFrame = undefined
        tick()
      }
      if (state === 'PEEK_EXIT' && engageHolding) {
        const timer = globalThis.setTimeout(run, Math.max(0, Math.ceil(idleRemainingMs)))
        cancelPendingFrame = () => {
          globalThis.clearTimeout(timer)
        }
        return
      }
      if (options.requestFrame !== undefined) {
        const id = options.requestFrame(run)
        cancelPendingFrame = () => {
          if (options.cancelFrame !== undefined) options.cancelFrame(id)
          else globalThis.clearTimeout(id)
        }
      } else {
        const timer = globalThis.setTimeout(run, 16)
        cancelPendingFrame = () => {
          globalThis.clearTimeout(timer)
        }
      }
    }
  }

  const computeCurrentWindowX = (): number | undefined =>
    side === null || visLocal === undefined || pivotRect === undefined || workArea === undefined
      ? undefined
      : probeWindowX(side, exposure, rotatedRegionBounds(visLocal, pivotRect, angleDeg), workArea)

  const emitPose = (includeWindowX = true): void => {
    const windowX = includeWindowX ? computeCurrentWindowX() : undefined
    options.onPose?.({ state, side, angleDeg, exposure, ...pickDefined({ windowX }) })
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
      const windowX = restorePosition ? prevRestoreX : undefined
      options.onPose?.({ state: 'NORMAL', side: null, angleDeg: 0, exposure: 1, ...pickDefined({ windowX }) })
      if (windowX !== undefined) options.onRestore?.(windowX)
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
    stopLoop()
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

  const startPeekEnter = (currentMs: number): void => {
    if (side === null) {
      resetToNormal(false)
      return
    }
    beginTransition('PEEK_ENTER', 'enter', EDGE_ENTER_MS, peekTargetAngle(side), EDGE_PEEK_EXPOSURE, currentMs)
    emitPose(true)
  }

  const tick = (nowMs?: number): void => {
    if (disposed || state === 'NORMAL' || state === 'SUPPRESSED' || state === 'PEEKING') return
    const currentMs = nowMs ?? now()

    if (state === 'PROBED') {
      startPeekEnter(currentMs)
      return
    }

    if (state === 'PEEK_EXIT' && engageHolding) {
      const dt = Math.max(0, currentMs - lastTickMs)
      lastTickMs = currentMs
      idleRemainingMs = Math.max(0, idleRemainingMs - dt)
      if (idleRemainingMs <= 0 && side !== null) {
        startPeekEnter(currentMs)
        return
      }
      ensureLoop()
      return
    }

    const progress = easedProgress(Math.max(0, currentMs - transitionStartMs), transitionDurationMs)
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

  return {
    getState: () => state,
    getSide: () => side,
    getAngleDeg: () => angleDeg,
    getExposure: () => exposure,
    isEnabled: () => enabled,
    isActive: () => state !== 'NORMAL',

    setEnabled: (nextEnabled, nextSide) => {
      if (disposed) return
      if (nextSide !== undefined) preferredSide = nextSide
      if (enabled === nextEnabled) return
      enabled = nextEnabled
      if (!enabled) resetToNormal(true)
    },

    setSuppressed: (nextSuppressed) => {
      if (disposed || suppressedFlag === nextSuppressed) return
      suppressedFlag = nextSuppressed
      if (nextSuppressed) {
        if (state === 'NORMAL' || state === 'SUPPRESSED') return
        stopLoop()
        const pausedAtMs = now()
        if (state === 'PEEK_EXIT' && engageHolding) {
          idleRemainingMs = Math.max(0, idleRemainingMs - Math.max(0, pausedAtMs - lastTickMs))
        }
        frozen = { state, transitionKind, pausedAtMs, idleRemainingMs }
        state = 'SUPPRESSED'
        angleDeg = 0
        exposure = 1
        options.onPose?.({ state: 'SUPPRESSED', side, angleDeg: 0, exposure: 1, ...pickDefined({ windowX: restoreX }) })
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
        state = 'PEEKING'
        angleDeg = peekTargetAngle(side)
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
      if (snap.state === 'PEEK_ENTER') {
        toAngle = peekTargetAngle(side)
        if (isReducedMotion()) fromAngle = 0
      } else if (isReducedMotion()) {
        fromAngle = 0
        toAngle = 0
      }
      transitionStartMs = resumedAt - Math.max(0, snap.pausedAtMs - transitionStartMs)
      lastTickMs = resumedAt
      state = snap.state
      ensureLoop()
    },

    evaluateEdge: (input) => {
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
    },

    onClick: () => {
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
          stopLoop()
          ensureLoop()
        }
        return true
      }
      return false
    },

    onDragStarted: () => {
      if (!disposed && state !== 'NORMAL') resetToNormal(false)
    },

    exit: (animate = true) => {
      if (disposed || state === 'NORMAL') return
      if (!animate || state === 'SUPPRESSED' || state === 'PROBED') {
        resetToNormal(true)
        return
      }
      beginTransition('PEEK_EXIT', 'leave', EDGE_RETURN_MS, 0, 1, now())
      emitPose(true)
    },

    tick,

    dispose: () => {
      if (disposed) return
      disposed = true
      stopLoop()
      frozen = undefined
      state = 'NORMAL'
      side = null
      angleDeg = 0
      exposure = 1
    },
  }
}
