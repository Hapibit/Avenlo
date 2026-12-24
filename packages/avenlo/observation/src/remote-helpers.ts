/**
 * Pure stream-diffing, equality comparators, and fast-control validation helpers
 * backing {@link ObservationUiRemote}.
 */

import type { SessionId } from '@deepseek-ai/dsh-session'
import { pickDefined } from './internal-utils.ts'
import {
  ObservationError,
  type CoDriveEvent,
  type DesktopSkillStoreLike,
  type FastControlSettingsPatch,
  type ObservationFeatureSettingsPatch,
  type ObservationSettingsView,
  type ObservationUiStatus,
  type R2ConfirmationPreview,
} from './types.ts'
import { isMouseSpeedProfile } from './types-fast-control.ts'
import { sameCoDriveAnnotation } from './skydive-annotations.ts'
import { isPlainObject } from './ui-tree-utils.ts'

/** Optional runtime state and persistence hooks wired into {@link ObservationUiRemote}. */
export interface ObservationUiRemoteOptions {
  /** Read the live `enableControl` flag. */
  readonly isControlEnabled?: () => boolean
  /** Synchronously apply `enableControl` in memory (and refresh root Agent tools) before persisting to disk. */
  readonly applyControlEnabledSync?: (enabled: boolean) => void
  /** Persist `enableControl` to `$DSH_HOME/avenlo/observation/settings.json`. */
  readonly persistControlEnabled?: (enabled: boolean) => Promise<void>
  /** Persist `ambientEnabled` to `$DSH_HOME/avenlo/observation/settings.json`. */
  readonly persistAmbientEnabled?: (enabled: boolean) => Promise<void>
  /** Read optional feature settings (`groundingEndpoint`, `groundingModel`, `coDriveEnabled`, `spotlightEnabled`, fast-control). */
  readonly getFeatureSettings?: () => ObservationFeatureSettingsPatch
  /** Persist extended feature settings (`groundingEndpoint`, `groundingModel`, `coDriveEnabled`, `spotlightEnabled`, fast-control). */
  readonly persistFeatureSettings?: (
    patch: ObservationFeatureSettingsPatch,
  ) => Promise<ObservationFeatureSettingsPatch | void>
  /** Optional persistence hook specialized for fast-control & kill-switch preferences (falls back to `persistFeatureSettings`). */
  readonly persistFastControlSettings?: (
    patch: FastControlSettingsPatch,
  ) => Promise<ObservationFeatureSettingsPatch | void>
  /** Enumerate tracked root session identifiers for active session counts and global revocation. */
  readonly trackedSessions?: () => Iterable<SessionId>
  /** Invoked on global emergency revocation to clear cached screenshot geometry. */
  readonly onGlobalRevoke?: () => void
  /** Invoked when the owner hibernates idle observation/OCR workers to reclaim RAM. */
  readonly onHibernate?: () => Promise<void> | void
  /** Invoked synchronously/immediately on CoDrive hardware interrupt (`< 10 ms`) to release modifiers. */
  readonly onCoDriveInterrupt?: (info: {
    readonly sessionId?: string
    readonly reason: 'wm_input' | 'esc' | 'panic'
    readonly mode?: 'hard_revoke' | 'soft_yield'
  }) => Promise<boolean | 'not_needed'> | boolean | 'not_needed'
  /** Return `true` when physical `wm_input` during a session should soft-yield (pause without revoking Tier-2 consent). */
  readonly shouldSoftYieldCoDrive?: (sessionId: SessionId) => boolean
  /** Soft-yield handler interrupting in-flight control actions without revoking Tier-2 session consent. */
  readonly onCoDriveSoftYield?: (sessionId: SessionId) => boolean
  /** Notified when active `watchCoDrive` subscriber count transitions between 0 and >=1. */
  readonly onCoDriveSubscriberChange?: (count: number) => void
  /** Isolated desktop skill store instance or lazy accessor backing skill management Remote APIs. */
  readonly skillStore?: DesktopSkillStoreLike | (() => DesktopSkillStoreLike | undefined)
  /** Return whether continuous active-session live screen vision streaming is running for `sessionId`. */
  readonly isLiveVisionActive?: (sessionId: SessionId) => boolean
  /** Return whether a desktop control action or CoDrive batch is currently in flight for `sessionId`. */
  readonly isInFlightControl?: (sessionId: SessionId) => boolean
  /** Maximum milliseconds `waitCoDriveReady` waits for desktop takeover ACK before failing closed (default `1500`). */
  readonly takeoverReadyTimeoutMs?: number
}

/**
 * Compare two session observation privacy status snapshots for stream deduplication.
 * @param left - Previous emitted status snapshot.
 * @param right - Candidate next status snapshot.
 * @returns `true` when both snapshots represent identical status values.
 */
export function sameObservationStatus(left: ObservationUiStatus, right: ObservationUiStatus): boolean {
  return (
    left.active === right.active
    && left.lastTarget === right.lastTarget
    && left.updatedAt === right.updatedAt
    && left.ambientEnabled === right.ambientEnabled
    && left.ambientCategory === right.ambientCategory
    && left.ambientPaused === right.ambientPaused
    && left.liveVisionActive === right.liveVisionActive
    && left.inFlightControl === right.inFlightControl
    && left.observeTargets.length === right.observeTargets.length
    && left.controlTargets.length === right.controlTargets.length
    && left.observeTargets.every((item, idx) => item === right.observeTargets[idx])
    && left.controlTargets.every((item, idx) => item === right.controlTargets[idx])
  )
}

/**
 * Compare two global observation settings views including extended and fast-control fields.
 * @param left - Previous emitted settings snapshot.
 * @param right - Candidate next settings snapshot.
 * @returns `true` when all visible settings fields match.
 */
export function sameObservationSettingsView(
  left: ObservationSettingsView,
  right: ObservationSettingsView,
): boolean {
  return (
    left.enableControl === right.enableControl
    && left.ambientEnabled === right.ambientEnabled
    && left.ambientCategory === right.ambientCategory
    && left.ambientPaused === right.ambientPaused
    && left.activeObserveSessions === right.activeObserveSessions
    && left.activeControlSessions === right.activeControlSessions
    && left.groundingEndpoint === right.groundingEndpoint
    && left.groundingModel === right.groundingModel
    && left.coDriveEnabled === right.coDriveEnabled
    && left.spotlightEnabled === right.spotlightEnabled
    && left.mouseSpeed === right.mouseSpeed
    && left.dryRunDefault === right.dryRunDefault
    && left.cornerFailSafe === right.cornerFailSafe
  )
}

/**
 * Compare two R2 confirmation previews by token, expiry, and image payload.
 * @param left - Previous emitted R2 preview or `null`.
 * @param right - Candidate next R2 preview or `null`.
 * @returns `true` when both previews are identical.
 */
export function sameR2ConfirmationPreview(
  left: R2ConfirmationPreview | null,
  right: R2ConfirmationPreview | null,
): boolean {
  if (left === right) return true
  if (left === null || right === null) return false
  return left.token === right.token && left.expiresAt === right.expiresAt && left.pngBase64 === right.pngBase64
}

/**
 * Compare two CoDrive overlay frames including mode, ripple, point, and target rect.
 * @param left - Previous emitted CoDrive frame.
 * @param right - Candidate next CoDrive frame.
 * @returns `true` when both frames represent the same CoDrive UI state.
 */
export function sameCoDriveEventFrame(left: CoDriveEvent, right: CoDriveEvent): boolean {
  // Two distinct deliveries can click the same pixel in consecutive steps.
  if (left.pointerConfirmed || right.pointerConfirmed) return left === right
  return (
    left.active === right.active
    && left.takeoverId === right.takeoverId
    && left.sessionId === right.sessionId
    && left.phase === right.phase
    && left.mode === right.mode
    && left.controlState === right.controlState
    && left.ripple === right.ripple
    && left.requireConfirmedPointer === right.requireConfirmedPointer
    && left.label === right.label
    && left.reason === right.reason
    && left.point?.x === right.point?.x
    && left.point?.y === right.point?.y
    && left.targetRect?.x === right.targetRect?.x
    && left.targetRect?.y === right.targetRect?.y
    && left.targetRect?.w === right.targetRect?.w
    && left.targetRect?.h === right.targetRect?.h
    && sameCoDriveAnnotation(left.annotation, right.annotation)
  )
}

/**
 * Validate and extract fast-control patch fields at the Remote RPC boundary.
 * @param raw - Untrusted RPC patch payload.
 * @returns Sanitized {@link FastControlSettingsPatch}.
 */
export function validateFastControlPatch(raw: unknown): FastControlSettingsPatch {
  if (!isPlainObject(raw)) {
    throw new ObservationError('INVALID_ACTION', 'observation: fastControlSettings 参数必须是对象')
  }
  if (raw.mouseSpeed !== undefined && !isMouseSpeedProfile(raw.mouseSpeed)) {
    throw new ObservationError('INVALID_ACTION', 'observation: mouseSpeed 必须是 instant、fast 或 natural')
  }
  if (raw.dryRunDefault !== undefined && typeof raw.dryRunDefault !== 'boolean') {
    throw new ObservationError('INVALID_ACTION', 'observation: dryRunDefault 必须是布尔值')
  }
  if (raw.cornerFailSafe !== undefined && typeof raw.cornerFailSafe !== 'boolean') {
    throw new ObservationError('INVALID_ACTION', 'observation: cornerFailSafe 必须是布尔值')
  }
  return pickDefined({
    mouseSpeed: isMouseSpeedProfile(raw.mouseSpeed) ? raw.mouseSpeed : undefined,
    dryRunDefault: typeof raw.dryRunDefault === 'boolean' ? raw.dryRunDefault : undefined,
    cornerFailSafe: typeof raw.cornerFailSafe === 'boolean' ? raw.cornerFailSafe : undefined,
  })
}

/**
 * Normalize and retain only valid defined feature and fast-control settings fields from a partial document or patch.
 * @param patch - Partial settings object to normalize.
 * @param omitEmptyStrings - Drop empty strings when `true`; preserve `''` when `false` to clear persisted fields.
 * @returns Sanitized {@link ObservationFeatureSettingsPatch}.
 */
export function sanitizeFeatureSettingsPatch(
  patch: Partial<ObservationFeatureSettingsPatch>,
  omitEmptyStrings = true,
): ObservationFeatureSettingsPatch {
  const endpoint = patch.groundingEndpoint?.trim()
  const model = patch.groundingModel?.trim()
  const keepString = (val: string | undefined): string | undefined => (
    val !== undefined && (!omitEmptyStrings || val.length > 0) ? val : undefined
  )
  return pickDefined({
    groundingEndpoint: keepString(endpoint),
    groundingModel: keepString(model),
    coDriveEnabled: typeof patch.coDriveEnabled === 'boolean' ? patch.coDriveEnabled : undefined,
    spotlightEnabled: typeof patch.spotlightEnabled === 'boolean' ? patch.spotlightEnabled : undefined,
    mouseSpeed: isMouseSpeedProfile(patch.mouseSpeed) ? patch.mouseSpeed : undefined,
    dryRunDefault: typeof patch.dryRunDefault === 'boolean' ? patch.dryRunDefault : undefined,
    cornerFailSafe: typeof patch.cornerFailSafe === 'boolean' ? patch.cornerFailSafe : undefined,
  })
}

/**
 * Emit an initial snapshot and subsequent distinct state transitions until `signal` aborts.
 * @param signal - Stream cancellation signal.
 * @param readSnapshot - Callback reading the latest state snapshot.
 * @param isEqual - Equality comparator suppressing duplicate frames.
 * @param subscribe - Subscribes a wake callback and returns an unsubscriber.
 * @returns Async iterable yielding the initial snapshot and each distinct update.
 */
export async function* streamObservationChanges<T>(
  signal: AbortSignal,
  readSnapshot: () => T,
  isEqual: (left: T, right: T) => boolean,
  subscribe: (wake: () => void) => () => void,
): AsyncIterable<T> {
  let pendingWake: (() => void) | null = null
  let dirty = false
  const wake = (): void => {
    dirty = true
    const fn = pendingWake
    pendingWake = null
    fn?.()
  }
  const onAbort = (): void => {
    const fn = pendingWake
    pendingWake = null
    fn?.()
  }
  const hasUpdate = (): boolean => dirty
  const aborted = (): boolean => signal.aborted
  signal.addEventListener('abort', onAbort, { once: true })
  const unsubscribe = subscribe(wake)
  try {
    let lastEmitted = readSnapshot()
    yield lastEmitted
    while (!aborted()) {
      if (!hasUpdate()) {
        await new Promise<void>((resolve) => {
          pendingWake = resolve
        })
      }
      if (aborted()) break
      dirty = false
      const next = readSnapshot()
      if (!isEqual(lastEmitted, next)) {
        lastEmitted = next
        yield next
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    unsubscribe()
  }
}
