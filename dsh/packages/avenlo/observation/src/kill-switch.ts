/**
 * Triple-redundant physical control kill-switch engine (pure cross-platform TypeScript):
 * 1. `DoubleEscDetector`: trips on two Escape presses within `< 600ms`;
 * 2. `CornerSlamDetector`: trips when cursor slams into any corner (`<= 4px`) of virtual screen bounds;
 * 3. `HumanTakeoverDetector`: trips when `GetCursorPos` diverges from AI target by `>= 36px`.
 * @module @deepseek-ai/dsh-avenlo-observation/src/kill-switch
 */

import type {
  FastMousePoint,
  KillSwitchReason,
  KillSwitchSnapshot,
  VirtualScreenBounds,
} from './types-fast-control.ts'

/** Default maximum gap in milliseconds between two Escape key presses (`< 600ms`). */
export const DEFAULT_DOUBLE_ESC_WINDOW_MS = 600

/** Default corner fail-safe zone thickness in physical pixels (`<= 4px`). */
export const DEFAULT_CORNER_MARGIN_PX = 4

/** Default cursor deviation threshold in pixels detecting human mouse takeover (`>= 36px`). */
export const DEFAULT_HUMAN_TAKEOVER_THRESHOLD_PX = 36

/** Options configuring {@link DoubleEscDetector}. */
export interface DoubleEscDetectorOptions {
  readonly windowMs?: number
}

/**
 * Detects rapid double-Escape presses within `< windowMs` (default `600ms`).
 */
export class DoubleEscDetector {
  private readonly windowMs: number
  private lastPressMs: number | undefined

  /**
   * Create a double-Escape detector.
   * @param options - Optional press window duration in milliseconds.
   */
  constructor(options: DoubleEscDetectorOptions = {}) {
    const rawWindow = options.windowMs
    this.windowMs = rawWindow !== undefined && Number.isFinite(rawWindow) && rawWindow > 0
      ? Math.trunc(rawWindow)
      : DEFAULT_DOUBLE_ESC_WINDOW_MS
  }

  /**
   * Record one Escape key press timestamp and report whether it completed a double-Escape chord.
   * @param nowMs - Monotonic or epoch timestamp in milliseconds (defaults to `Date.now()`).
   * @returns `true` when the elapsed time since the previous press is strictly less than `windowMs`.
   */
  recordPress(nowMs: number = Date.now()): boolean {
    if (!Number.isFinite(nowMs)) return false
    const previous = this.lastPressMs
    this.lastPressMs = nowMs
    if (previous === undefined || nowMs < previous) {
      return false
    }
    return nowMs - previous < this.windowMs
  }

  /** Clear recorded Escape press history. */
  reset(): void {
    this.lastPressMs = undefined
  }
}

/** Options configuring {@link CornerSlamDetector}. */
export interface CornerSlamDetectorOptions {
  readonly marginPx?: number
  readonly enabled?: boolean
}

/**
 * PyAutoGUI / OpenSky style corner fail-safe detector over multi-monitor virtual desktop bounds.
 */
export class CornerSlamDetector {
  private readonly marginPx: number
  private enabled: boolean

  /**
   * Create a virtual-desktop corner fail-safe detector.
   * @param options - Optional corner margin (`<= 4px` default) and initial enabled toggle.
   */
  constructor(options: CornerSlamDetectorOptions = {}) {
    const rawMargin = options.marginPx
    this.marginPx = rawMargin !== undefined && Number.isFinite(rawMargin) && rawMargin >= 0
      ? Math.trunc(rawMargin)
      : DEFAULT_CORNER_MARGIN_PX
    this.enabled = options.enabled !== false
  }

  /**
   * Enable or disable corner slam detection dynamically.
   * @param enabled - Whether corner fail-safe checks are active.
   */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled
  }

  /**
   * Return whether corner fail-safe detection is currently enabled.
   * @returns `true` when active.
   */
  isEnabled(): boolean {
    return this.enabled
  }

  /**
   * Check whether `pos` lies inside any of the four `<= marginPx` corner zones of `bounds`.
   * @param pos - Current physical cursor coordinates.
   * @param bounds - Virtual desktop bounding rectangle (`left`, `top`, `width`, `height`).
   * @returns `true` when enabled and `pos` sits inside any corner fail-safe zone.
   */
  isCorner(pos: FastMousePoint, bounds: VirtualScreenBounds): boolean {
    if (!this.enabled) return false
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return false
    if (
      !Number.isFinite(bounds.left)
      || !Number.isFinite(bounds.top)
      || !Number.isFinite(bounds.width)
      || !Number.isFinite(bounds.height)
      || bounds.width <= 0
      || bounds.height <= 0
    ) {
      return false
    }

    const rightEdge = bounds.left + bounds.width - 1
    const bottomEdge = bounds.top + bounds.height - 1
    const nearLeft = pos.x >= bounds.left - 1 && pos.x <= bounds.left + this.marginPx
    const nearRight = pos.x >= rightEdge - this.marginPx && pos.x <= rightEdge + 1
    const nearTop = pos.y >= bounds.top - 1 && pos.y <= bounds.top + this.marginPx
    const nearBottom = pos.y >= bottomEdge - this.marginPx && pos.y <= bottomEdge + 1

    return (nearLeft && nearTop)
      || (nearRight && nearTop)
      || (nearLeft && nearBottom)
      || (nearRight && nearBottom)
  }
}

/** Options configuring {@link HumanTakeoverDetector}. */
export interface HumanTakeoverDetectorOptions {
  readonly thresholdPx?: number
}

/**
 * Detects human mouse takeover when physical cursor coordinates diverge from AI's previous target
 * by at least `thresholdPx` (default `36px`).
 */
export class HumanTakeoverDetector {
  private readonly thresholdPx: number

  /**
   * Create a human-takeover detector.
   * @param options - Optional Euclidean distance threshold in pixels (`>= 36px` default).
   */
  constructor(options: HumanTakeoverDetectorOptions = {}) {
    const rawThreshold = options.thresholdPx
    this.thresholdPx = rawThreshold !== undefined && Number.isFinite(rawThreshold) && rawThreshold > 0
      ? rawThreshold
      : DEFAULT_HUMAN_TAKEOVER_THRESHOLD_PX
  }

  /**
   * Measure Euclidean pixel distance between the physical cursor and the expected AI cursor position.
   * @param actualPos - Physical coordinates read from `GetCursorPos`.
   * @param expectedPos - Coordinates previously written by AI `SendInput`.
   * @returns Euclidean pixel distance (`0` when coordinates are non-finite).
   */
  measureDeviation(actualPos: FastMousePoint, expectedPos: FastMousePoint): number {
    if (
      !Number.isFinite(actualPos.x)
      || !Number.isFinite(actualPos.y)
      || !Number.isFinite(expectedPos.x)
      || !Number.isFinite(expectedPos.y)
    ) {
      return 0
    }
    return Math.hypot(actualPos.x - expectedPos.x, actualPos.y - expectedPos.y)
  }

  /**
   * Determine whether physical cursor divergence meets or exceeds `thresholdPx`.
   * @param actualPos - Physical coordinates read from `GetCursorPos`.
   * @param expectedPos - Coordinates previously written by AI `SendInput`.
   * @returns `true` when human mouse takeover is detected.
   */
  hasTakenOver(actualPos: FastMousePoint, expectedPos: FastMousePoint): boolean {
    return this.measureDeviation(actualPos, expectedPos) >= this.thresholdPx
  }
}

/** Options configuring {@link KillSwitchCoordinator}. */
export interface KillSwitchCoordinatorOptions {
  readonly escWindowMs?: number
  readonly cornerMarginPx?: number
  readonly cornerFailSafe?: boolean
  readonly takeoverThresholdPx?: number
  readonly virtualBounds?: VirtualScreenBounds
  readonly now?: () => number
}

const DEFAULT_VIRTUAL_BOUNDS: VirtualScreenBounds = {
  left: 0,
  top: 0,
  width: 1920,
  height: 1080,
}

/**
 * Unified coordinator aggregating double-Escape, corner-slam fail-safe, human-takeover,
 * and manual abort signals into a single idempotent emergency stop latch.
 */
export class KillSwitchCoordinator {
  private readonly escDetector: DoubleEscDetector
  private readonly cornerDetector: CornerSlamDetector
  private readonly takeoverDetector: HumanTakeoverDetector
  private readonly listeners = new Set<(snapshot: KillSwitchSnapshot) => void>()
  private readonly now: () => number
  private virtualBounds: VirtualScreenBounds
  private currentSnapshot: KillSwitchSnapshot = { tripped: false }

  /**
   * Create a unified kill-switch coordinator.
   * @param options - Detector thresholds, virtual screen bounds, and clock override.
   */
  constructor(options: KillSwitchCoordinatorOptions = {}) {
    this.escDetector = new DoubleEscDetector(
      options.escWindowMs === undefined ? {} : { windowMs: options.escWindowMs },
    )
    this.cornerDetector = new CornerSlamDetector({
      ...(options.cornerMarginPx === undefined ? {} : { marginPx: options.cornerMarginPx }),
      ...(options.cornerFailSafe === undefined ? {} : { enabled: options.cornerFailSafe }),
    })
    this.takeoverDetector = new HumanTakeoverDetector(
      options.takeoverThresholdPx === undefined ? {} : { thresholdPx: options.takeoverThresholdPx },
    )
    this.virtualBounds = options.virtualBounds ?? DEFAULT_VIRTUAL_BOUNDS
    this.now = options.now ?? Date.now
  }

  /**
   * Return whether the kill-switch latch is currently tripped.
   * @returns `true` once any safety trigger fires until {@link reset}.
   */
  isTripped(): boolean {
    return this.currentSnapshot.tripped
  }

  /**
   * Read the current immutable kill-switch state snapshot.
   * @returns Latest {@link KillSwitchSnapshot}.
   */
  snapshot(): KillSwitchSnapshot {
    return this.currentSnapshot
  }

  /**
   * Update corner fail-safe active state dynamically.
   * @param enabled - Whether corner slam triggers the kill-switch.
   */
  setCornerFailSafe(enabled: boolean): void {
    this.cornerDetector.setEnabled(enabled)
  }

  /**
   * Update default virtual desktop bounds used when `checkCursor` omits explicit bounds.
   * @param bounds - Latest virtual screen bounds.
   */
  setVirtualBounds(bounds: VirtualScreenBounds): void {
    this.virtualBounds = bounds
  }

  /**
   * Trip the kill-switch immediately with `reason` (idempotent after first trip).
   * @param reason - Machine-readable trip cause.
   * @param detail - Optional diagnostic detail.
   * @param cursorPos - Optional cursor position observed when tripped.
   * @returns Resulting {@link KillSwitchSnapshot}.
   */
  trigger(reason: KillSwitchReason, detail?: string, cursorPos?: FastMousePoint): KillSwitchSnapshot {
    if (this.currentSnapshot.tripped) {
      return this.currentSnapshot
    }
    const next: KillSwitchSnapshot = {
      tripped: true,
      reason,
      trippedAt: this.now(),
      ...(detail === undefined ? {} : { detail }),
      ...(cursorPos === undefined ? {} : { cursorPos }),
    }
    this.currentSnapshot = next
    for (const listener of [...this.listeners]) {
      listener(next)
    }
    return next
  }

  /**
   * Check physical cursor coordinates against corner fail-safe bounds and optional expected AI target.
   * @param pos - Current physical cursor coordinates from `GetCursorPos`.
   * @param expectedPos - Previous AI cursor target coordinate, if AI already moved the cursor.
   * @param virtualBounds - Optional virtual screen bounds overriding coordinator defaults.
   * @returns Updated {@link KillSwitchSnapshot}.
   */
  checkCursor(
    pos: FastMousePoint,
    expectedPos?: FastMousePoint,
    virtualBounds?: VirtualScreenBounds,
  ): KillSwitchSnapshot {
    if (this.currentSnapshot.tripped) {
      return this.currentSnapshot
    }
    const bounds = virtualBounds ?? this.virtualBounds
    if (this.cornerDetector.isCorner(pos, bounds)) {
      return this.trigger(
        'corner_slam',
        `Cursor entered fail-safe corner at (${String(pos.x)}, ${String(pos.y)})`,
        pos,
      )
    }
    if (expectedPos !== undefined && this.takeoverDetector.hasTakenOver(pos, expectedPos)) {
      const dist = Math.round(this.takeoverDetector.measureDeviation(pos, expectedPos))
      return this.trigger(
        'human_mouse_takeover',
        `Human cursor takeover detected (${String(dist)}px away from expected (${String(expectedPos.x)}, ${String(expectedPos.y)}))`,
        pos,
      )
    }
    return this.currentSnapshot
  }

  /**
   * Record an Escape key press timestamp and trip `'double_esc'` when pressed twice inside `< 600ms`.
   * @param nowMs - Optional press timestamp in milliseconds (defaults to coordinator clock).
   * @returns Updated {@link KillSwitchSnapshot}.
   */
  recordEscapeKey(nowMs: number = this.now()): KillSwitchSnapshot {
    if (this.currentSnapshot.tripped) {
      return this.currentSnapshot
    }
    if (this.escDetector.recordPress(nowMs)) {
      return this.trigger('double_esc', 'Double Escape kill-switch pressed within window')
    }
    return this.currentSnapshot
  }

  /**
   * Subscribe to emergency kill-switch trip transitions.
   * @param listener - Callback invoked once when the coordinator transitions into tripped state.
   * @returns Idempotent disposer unregistering `listener`.
   */
  onTripped(listener: (snapshot: KillSwitchSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Reset the kill-switch latch and Escape key press history for a fresh run. */
  reset(): void {
    this.currentSnapshot = { tripped: false }
    this.escDetector.reset()
  }
}
