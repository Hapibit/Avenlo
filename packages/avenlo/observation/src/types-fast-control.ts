/**
 * Shared types for sub-millisecond Win32 fast mouse control, hardware kill-switch safety,
 * 128x128 local ROI pixel verification, and Open-Skydive / Freefall HTTP bridge adapters.
 * @module @deepseek-ai/dsh-avenlo-observation/src/types-fast-control
 */

/** Mouse trajectory speed profile controlling Win32 `SendInput` batching and interpolation. */
export type MouseSpeedProfile = 'instant' | 'fast' | 'natural'

/** Channel triggering a mid-task soft redirection of an active desktop control operation. */
export type ControlRedirectReason = 'voice_barge_in' | 'user_steer'

/** Validated tuple of supported {@link MouseSpeedProfile} values. */
export const MOUSE_SPEED_PROFILES: readonly MouseSpeedProfile[] = ['instant', 'fast', 'natural'] as const

/**
 * Check whether `value` is a valid {@link MouseSpeedProfile}.
 * @param value - Unknown candidate value to test.
 * @returns `true` when `value` is `'instant'`, `'fast'`, or `'natural'`.
 */
export function isMouseSpeedProfile(value: unknown): value is MouseSpeedProfile {
  return value === 'instant' || value === 'fast' || value === 'natural'
}

/** Mouse button identifiers supported by fast Win32 pointer macros. */
export type FastMouseButton = 'left' | 'right' | 'middle'

/** Physical screen-space coordinate point `(x, y)` in virtual desktop pixels. */
export interface FastMousePoint {
  readonly x: number
  readonly y: number
}

/** Multi-monitor virtual desktop bounding rectangle (`SM_*VIRTUALSCREEN` coordinates). */
export interface VirtualScreenBounds {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

/** Scroll direction tokens accepted by {@link FastMouseStep} scroll commands. */
export type FastMouseScrollDirection = 'up' | 'down' | 'left' | 'right'

/** Single waypoint emitted by the fast mouse trajectory planner. */
export interface MouseTrajectoryWaypoint {
  readonly x: number
  readonly y: number
  readonly stepDelayMs: number
}

/** Atomic pointer step executable via {@link executeFastMouseStep} or {@link executeFastMouseBatch}. */
export type FastMouseStep =
  | {
    readonly kind: 'move'
    readonly x: number
    readonly y: number
    readonly speedProfile?: MouseSpeedProfile
    readonly delayAfterMs?: number
  }
  | {
    readonly kind: 'click'
    readonly x: number
    readonly y: number
    readonly button?: FastMouseButton
    readonly speedProfile?: MouseSpeedProfile
    readonly delayAfterMs?: number
  }
  | {
    readonly kind: 'double_click'
    readonly x: number
    readonly y: number
    readonly button?: FastMouseButton
    readonly speedProfile?: MouseSpeedProfile
    readonly delayAfterMs?: number
  }
  | {
    readonly kind: 'triple_click'
    readonly x: number
    readonly y: number
    readonly button?: FastMouseButton
    readonly speedProfile?: MouseSpeedProfile
    readonly delayAfterMs?: number
  }
  | {
    readonly kind: 'right_click'
    readonly x: number
    readonly y: number
    readonly speedProfile?: MouseSpeedProfile
    readonly delayAfterMs?: number
  }
  | {
    readonly kind: 'drag'
    readonly x: number
    readonly y: number
    readonly toX: number
    readonly toY: number
    readonly button?: FastMouseButton
    readonly speedProfile?: MouseSpeedProfile
    readonly delayAfterMs?: number
  }
  | {
    readonly kind: 'scroll'
    readonly x?: number
    readonly y?: number
    readonly deltaX?: number
    readonly deltaY?: number
    readonly direction?: FastMouseScrollDirection
    readonly amount?: number
    readonly speedProfile?: MouseSpeedProfile
    readonly delayAfterMs?: number
  }

/** Machine-readable reason why the physical control kill-switch tripped. */
export type KillSwitchReason =
  | 'double_esc'
  | 'corner_slam'
  | 'human_mouse_takeover'
  | 'manual_abort'

/** Immutable snapshot describing the current state of {@link KillSwitchCoordinator}. */
export interface KillSwitchSnapshot {
  readonly tripped: boolean
  readonly reason?: KillSwitchReason
  readonly detail?: string
  readonly trippedAt?: number
  readonly cursorPos?: FastMousePoint
}

/** Execution summary returned by `executeFastMouseStep` and `executeFastMouseBatch`. */
export interface FastMouseBatchResult {
  readonly executedSteps: number
  readonly totalSteps: number
  readonly elapsedMs: number
  readonly aborted: boolean
  readonly abortReason?: KillSwitchReason
  readonly abortDetail?: string
  readonly finalPos: FastMousePoint
  readonly dispatchedEvents: number
}

/** Clamped physical desktop rectangle covered by a local ROI capture. */
export interface RoiBounds {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

/** Raw 8-bit grayscale ROI sample captured around an interaction coordinate. */
export interface RoiGrayscaleSample {
  readonly roiBounds: RoiBounds
  readonly luma: Uint8Array
  readonly captureMs: number
  readonly fallbackUsed: boolean
}

/** Result of comparing before/after local ROI grayscale captures around `(x, y)`. */
export interface RoiDiffResult {
  readonly changed: boolean
  readonly mad: number
  readonly changedRatio: number
  readonly roiBounds: RoiBounds
  readonly captureMs: number
  readonly fallbackUsed: boolean
}

/** Optional fast-control preferences persisted inside `settings.json`. */
export interface FastControlSettingsFields {
  readonly mouseSpeed?: MouseSpeedProfile
  readonly dryRunDefault?: boolean
  readonly cornerFailSafe?: boolean
}

/** Resolved fast-control preferences with closed runtime defaults applied. */
export interface ResolvedFastControlSettings {
  readonly mouseSpeed: MouseSpeedProfile
  readonly dryRunDefault: boolean
  readonly cornerFailSafe: boolean
}

/** Raw fields serialized into one Win32 `INPUT` (`INPUT_MOUSE`) structure. */
export interface Win32MouseEventSpec {
  readonly dx: number
  readonly dy: number
  readonly mouseData?: number
  readonly dwFlags: number
  readonly time?: number
  readonly dwExtraInfo?: bigint | number
}

/** Decoded Win32 `INPUT` (`INPUT_MOUSE`) fields read back from binary buffer. */
export interface DecodedWin32MouseInput {
  readonly type: number
  readonly dx: number
  readonly dy: number
  readonly mouseData: number
  readonly dwFlags: number
  readonly time: number
  readonly dwExtraInfo: bigint
}

/** Normalized virtual-desktop absolute pointer payload (`0..65535`). */
export interface NormalizedVirtualCoord {
  readonly dx: number
  readonly dy: number
  readonly clampedX: number
  readonly clampedY: number
  readonly flags: number
}

/** Injectable Win32 mouse FFI interface enabling 100% offline deterministic unit testing. */
export interface Win32MouseFfi {
  readonly sendInput: (count: number, buffer: Buffer, cbSize: number) => number
  readonly getCursorPos: () => FastMousePoint | null
  readonly setCursorPos?: (x: number, y: number) => boolean
  readonly getVirtualScreenBounds: () => VirtualScreenBounds
  readonly getAsyncKeyState?: (vk: number) => number
  readonly pointerSize?: 4 | 8
}

/** Structural contract satisfied by {@link KillSwitchCoordinator} for fast-mouse safety checks. */
export interface KillSwitchController {
  setVirtualBounds(bounds: VirtualScreenBounds): void
  setCornerFailSafe(enabled: boolean): void
  trigger(reason: KillSwitchReason, detail?: string, cursorPos?: FastMousePoint): KillSwitchSnapshot
  recordEscapeKey(nowMs?: number): KillSwitchSnapshot | boolean
  isTripped(): boolean
  snapshot(): KillSwitchSnapshot
  checkCursor(pos: FastMousePoint, expectedPos?: FastMousePoint, boundsOverride?: VirtualScreenBounds): KillSwitchSnapshot
}

/** Execution options for `executeFastMouseStep` and `executeFastMouseBatch`. */
export interface FastMouseExecutionOptions {
  readonly speedProfile?: MouseSpeedProfile
  readonly cornerFailSafe?: boolean
  readonly dryRun?: boolean
  readonly signal?: AbortSignal
  readonly killSwitch?: KillSwitchController
  readonly onStepComplete?: (stepIndex: number) => void
  /** Invoked after cursor move & hover dwell, immediately before button DOWN, for hover-subtracted ROI baseline capture. */
  readonly onBeforeClickDown?: (point: FastMousePoint) => void | Promise<void>
  /** Invoked before a `drag` presses the mouse button down to enforce same-process start→end transitions. */
  readonly assertDragTransition?: (start: FastMousePoint, end: FastMousePoint) => void
  readonly nowMs?: () => number
  readonly sleepMs?: (ms: number, signal?: AbortSignal) => Promise<void>
}
