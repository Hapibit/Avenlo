/**
 * Pure headless kill-switch state machine (double-`Esc`, single-`Esc`, Corner Slam) and
 * sliding-window mouse micro-jitter deadzone reducer for Win32 `WM_INPUT` takeover leases.
 */

export const DEFAULT_DOUBLE_ESC_WINDOW_MS = 600
export const DEFAULT_CORNER_MARGIN_PX = 4

/** Wire-compatible interrupt reason emitted on `WmInputInterruptEvent.reason`. */
export type WmInputInterruptReason = 'wm_input' | 'esc' | 'double_escape' | 'corner_slam'

/** Precise user-reportable kill-switch reason recorded by `createWmInputLease`. */
export type DesktopKillSwitchReason = 'human_input' | 'escape' | 'double_escape' | 'corner_slam'

/** Rectangular display bounds used for Corner Slam fail-safe detection. */
export interface DesktopScreenBounds {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Configuration for the pure headless {@link createDesktopKillSwitchState} evaluator. */
export interface DesktopKillSwitchOptions {
  readonly doubleEscWindowMs?: number
  readonly cornerMarginPx?: number
  readonly screenBounds?: DesktopScreenBounds | readonly DesktopScreenBounds[]
  readonly cornerFailSafe?: boolean
}

/** Pure headless state machine evaluating double-`Esc` and screen-corner fail-safe triggers. */
export interface DesktopKillSwitchState {
  recordEscape(nowMs: number, leaseActive?: boolean): DesktopKillSwitchReason | null
  recordHumanInput(leaseActive: boolean): DesktopKillSwitchReason | null
  checkCursorPosition(
    point: { readonly x: number; readonly y: number },
    screenBoundsOverride?: DesktopScreenBounds | readonly DesktopScreenBounds[],
  ): DesktopKillSwitchReason | null
  setCornerFailSafe(enabled: boolean): void
  setScreenBounds(bounds: DesktopScreenBounds | readonly DesktopScreenBounds[] | undefined): void
  isCornerFailSafeEnabled(): boolean
  lastReason(): DesktopKillSwitchReason | null
  reset(): void
}

export interface WmInputInterruptEvent {
  readonly sessionId: string
  readonly reason: WmInputInterruptReason
  readonly elapsedMs: number
  readonly releasedModifiers: boolean
  readonly localReleaseStatus?: 'released' | 'skipped' | 'failed'
}

/** Zero-keylogging structural summary of a raw input packet: device handle, Escape stop flag, and mouse delta/buttons. */
export interface RawInputClassification {
  readonly dwType: number
  readonly hDevice: bigint
  readonly isEscapeKey: boolean
  readonly extraInfo?: bigint
  readonly mouseDeltaX?: number
  readonly mouseDeltaY?: number
  readonly mouseButtonFlags?: number
}

/** Rectangular display bounds or list of bounds used for Corner Slam fail-safe detection. */
export type VirtualScreenBoundsInput = DesktopScreenBounds | readonly DesktopScreenBounds[]

/** Static or lazy virtual screen bounds provider for Corner Slam fail-safe detection. */
export type VirtualScreenBoundsProvider = VirtualScreenBoundsInput | (() => VirtualScreenBoundsInput)

export interface WmInputLeaseFailSafeConfig {
  readonly cornerFailSafe?: boolean
  readonly virtualScreenBounds?: VirtualScreenBoundsProvider
  readonly getCursorPos?: () => { readonly x: number; readonly y: number } | null
}

/** Default fixed-window epoch (ms) capping mouse sensor micro-jitter integration when `mouseDeadzonePx > 0`. */
export const DEFAULT_MOUSE_DEADZONE_WINDOW_MS = 140

export interface MouseDeadzoneState {
  readonly sumDx: number
  readonly sumDy: number
  /** Net Euclidean displacement `Math.hypot(sumDx, sumDy)` within the active epoch. */
  readonly accumulatedPx: number
  readonly windowStartMs: number
  readonly updatedAtMs: number
}

/**
 * Pure fixed-window Euclidean deadzone reducer: integrates signed `(deltaX, deltaY)` vectors
 * over a capped `windowMs` epoch (`140ms`) so 1000Hz–8000Hz `±1px` micro-jitter cancels out,
 * and trips immediately when net Euclidean displacement `Math.hypot(sumDx, sumDy) >= deadzonePx`.
 */
export function stepMouseDeadzone(
  prev: MouseDeadzoneState | null,
  deltaX: number,
  deltaY: number,
  nowMs: number,
  deadzonePx: number,
  windowMs: number,
): { readonly tripped: boolean; readonly next: MouseDeadzoneState | null } {
  if (
    deadzonePx <= 0
    || windowMs <= 0
    || !Number.isFinite(deltaX)
    || !Number.isFinite(deltaY)
    || !Number.isFinite(nowMs)
    || !Number.isFinite(deadzonePx)
    || !Number.isFinite(windowMs)
  ) {
    return { tripped: true, next: null }
  }
  const withinEpoch = prev !== null
    && nowMs >= prev.updatedAtMs
    && nowMs >= prev.windowStartMs
    && nowMs - prev.windowStartMs <= windowMs
  const sumDx = (withinEpoch ? prev.sumDx : 0) + deltaX
  const sumDy = (withinEpoch ? prev.sumDy : 0) + deltaY
  const windowStartMs = withinEpoch ? prev.windowStartMs : nowMs
  const accumulatedPx = Math.hypot(sumDx, sumDy)
  if (accumulatedPx >= deadzonePx) return { tripped: true, next: null }
  return {
    tripped: false,
    next: { sumDx, sumDy, accumulatedPx, windowStartMs, updatedAtMs: nowMs },
  }
}

function isScreenBoundsArray(
  value: DesktopScreenBounds | readonly DesktopScreenBounds[],
): value is readonly DesktopScreenBounds[] {
  return Array.isArray(value)
}

export function normalizeScreenBoundsList(
  bounds: DesktopScreenBounds | readonly DesktopScreenBounds[] | undefined,
): readonly DesktopScreenBounds[] {
  if (bounds === undefined) return []
  const list: readonly DesktopScreenBounds[] = isScreenBoundsArray(bounds) ? bounds : [bounds]
  return list.filter(
    rect =>
      Number.isFinite(rect.x)
      && Number.isFinite(rect.y)
      && Number.isFinite(rect.width) && rect.width > 0
      && Number.isFinite(rect.height) && rect.height > 0,
  )
}

/**
 * Create a pure headless kill-switch evaluator supporting `< 600 ms` double-`Esc` global
 * circuit-breaking, single-`Esc` active-lease interruption, and `<= 4 px` Corner Slam fail-safe.
 */
export function createDesktopKillSwitchState(options: DesktopKillSwitchOptions = {}): DesktopKillSwitchState {
  const doubleEscWindowMs = options.doubleEscWindowMs ?? DEFAULT_DOUBLE_ESC_WINDOW_MS
  if (!Number.isFinite(doubleEscWindowMs) || doubleEscWindowMs <= 0) {
    throw new RangeError('Desktop kill switch doubleEscWindowMs must be a positive finite number')
  }
  const cornerMarginPx = options.cornerMarginPx ?? DEFAULT_CORNER_MARGIN_PX
  if (!Number.isFinite(cornerMarginPx) || cornerMarginPx < 0) {
    throw new RangeError('Desktop kill switch cornerMarginPx must be a non-negative finite number')
  }

  let cornerFailSafeEnabled = options.cornerFailSafe ?? true
  let configuredBounds = normalizeScreenBoundsList(options.screenBounds)
  let lastEscAtMs: number | null = null
  let recordedReason: DesktopKillSwitchReason | null = null

  return {
    recordEscape(nowMs: number, leaseActive = false): DesktopKillSwitchReason | null {
      if (!Number.isFinite(nowMs)) return null
      if (lastEscAtMs !== null) {
        const delta = nowMs - lastEscAtMs
        if (delta >= 0 && delta < doubleEscWindowMs) {
          lastEscAtMs = null
          recordedReason = 'double_escape'
          return 'double_escape'
        }
      }
      lastEscAtMs = nowMs
      if (leaseActive) {
        recordedReason = 'escape'
        return 'escape'
      }
      return null
    },

    recordHumanInput(leaseActive: boolean): DesktopKillSwitchReason | null {
      if (!leaseActive) return null
      recordedReason = 'human_input'
      return 'human_input'
    },

    checkCursorPosition(
      point: { readonly x: number; readonly y: number },
      screenBoundsOverride?: DesktopScreenBounds | readonly DesktopScreenBounds[],
    ): DesktopKillSwitchReason | null {
      if (!cornerFailSafeEnabled) return null
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return null
      const candidates = screenBoundsOverride !== undefined
        ? normalizeScreenBoundsList(screenBoundsOverride)
        : configuredBounds
      if (candidates.length === 0) return null
      for (const rect of candidates) {
        const left = rect.x
        const top = rect.y
        const right = rect.x + rect.width
        const bottom = rect.y + rect.height
        const inLeft = point.x >= left && point.x <= left + cornerMarginPx
        const inRight = point.x >= right - cornerMarginPx && point.x <= right
        const inTop = point.y >= top && point.y <= top + cornerMarginPx
        const inBottom = point.y >= bottom - cornerMarginPx && point.y <= bottom
        if ((inLeft || inRight) && (inTop || inBottom)) {
          recordedReason = 'corner_slam'
          return 'corner_slam'
        }
      }
      return null
    },

    setCornerFailSafe(enabled: boolean): void {
      cornerFailSafeEnabled = enabled
    },

    setScreenBounds(bounds: DesktopScreenBounds | readonly DesktopScreenBounds[] | undefined): void {
      configuredBounds = normalizeScreenBoundsList(bounds)
    },

    isCornerFailSafeEnabled(): boolean {
      return cornerFailSafeEnabled
    },

    lastReason(): DesktopKillSwitchReason | null {
      return recordedReason
    },

    reset(): void {
      lastEscAtMs = null
      recordedReason = null
    },
  }
}
