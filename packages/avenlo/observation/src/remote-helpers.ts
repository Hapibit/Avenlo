/**
 * Pure stream-diffing, equality comparators, and fast-control validation helpers
 * backing {@link ObservationUiRemote}.
 */

import { SessionId } from '@deepseek-ai/dsh-session'
import { pickDefined } from './internal-utils.ts'
import {
  ObservationError,
  type CoDriveEvent,
  type CoDriveInterruptInput,
  type CoDriveInterruptReceipt,
  type DesktopSkillStoreLike,
  type FastControlSettingsPatch,
  type ObservationFeatureSettingsPatch,
  type ObservationSettingsView,
  type ObservationUiStatus,
} from './types.ts'
import { isMouseSpeedProfile } from './types-fast-control.ts'
import { sameCoDriveAnnotation } from './skydive-annotations.ts'
import { isPlainObject } from './ui-tree-utils.ts'

/** Optional runtime state and persistence hooks wired into {@link ObservationUiRemote}. */
export interface ObservationUiRemoteOptions {
  /** Read the live `enableControl` flag. */
  readonly isControlEnabled?: () => boolean
  /** Synchronously apply `enableControl` in memory before persisting to disk (existing sessions keep frozen tool lists). */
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

/**
 * Serialize optimistic disable-first or persist-first boolean setting toggles with rollback on abort.
 * @param options - Channel callbacks, persistence hook, and rollback logger.
 */
export async function runBooleanSettingToggle(options: {
  readonly enabled: boolean
  readonly combined: AbortSignal
  readonly channel: 'control' | 'ambient'
  readonly nextSeq: () => number
  readonly readSeq: () => number
  readonly persist?: ((enabled: boolean) => Promise<void>) | undefined
  readonly enqueuePersist: <T>(channel: 'control' | 'ambient', task: () => Promise<T>) => Promise<T>
  readonly notifySettingsChanged: () => void
  readonly onDisableSync: () => void
  readonly onEnableSync: () => void
  readonly onRollbackError: (error: unknown) => void
}): Promise<void> {
  const seq = options.nextSeq()
  if (!options.enabled) {
    options.onDisableSync()
    options.notifySettingsChanged()
    await options.enqueuePersist(options.channel, async () => {
      if (seq !== options.readSeq()) return
      await options.persist?.(false)
    })
    return
  }
  const persistedTrue = await options.enqueuePersist(options.channel, async () => {
    if (seq !== options.readSeq() || options.combined.aborted) return false
    await options.persist?.(true)
    return true
  })
  if (options.combined.aborted) {
    if (persistedTrue && seq === options.readSeq()) {
      try {
        await options.enqueuePersist(options.channel, async () => {
          if (seq !== options.readSeq()) return
          await options.persist?.(false)
        })
      } catch (rollbackError) {
        options.onRollbackError(rollbackError)
      }
    }
    options.combined.throwIfAborted()
  }
  if (seq !== options.readSeq()) return
  options.onEnableSync()
  options.notifySettingsChanged()
}

/**
 * Execute a CoDrive soft-yield or hard-revoke interruption and await native modifier release confirmation.
 * @param deps - Runtime callbacks wired from {@link ObservationUiRemote}.
 * @param input - Interruption request payload.
 * @returns Interruption receipt with independently confirmed modifier release status.
 */
export async function executeCoDriveInterrupt(
  deps: {
    readonly shouldSoftYieldCoDrive?: ((sessionId: SessionId) => boolean) | undefined
    readonly onCoDriveSoftYield?: ((sessionId: SessionId) => boolean) | undefined
    readonly onCoDriveInterrupt?: ObservationUiRemoteOptions['onCoDriveInterrupt']
    readonly currentTakeoverSessionId: () => SessionId | undefined
    readonly currentCoDriveSessionId: () => string
    readonly retireTakeover: () => void
    readonly revokeControlSession: (sessionId: SessionId) => void
    readonly revokeAllControlSessions: () => readonly SessionId[]
    readonly collectCandidateSessions: () => Set<SessionId>
    readonly publishCoDriveState: (event: CoDriveEvent) => void
    readonly logWarn: (message: string, error: unknown) => void
  },
  input: CoDriveInterruptInput,
): Promise<CoDriveInterruptReceipt> {
  const startedAt = performance.now()
  const reason = input.reason ?? 'wm_input'
  const targetSession = input.sessionId?.trim()
  const targetSid = targetSession ? SessionId(targetSession) : undefined
  const softYield = (reason === 'wm_input' || reason === 'esc') && targetSid !== undefined && input.mode !== 'hard_revoke'
    && (input.mode === 'soft_yield' || deps.shouldSoftYieldCoDrive?.(targetSid) === true)
  let softYielded = false
  if (softYield) {
    try {
      softYielded = deps.onCoDriveSoftYield?.(targetSid) === true
    } catch (error) {
      deps.logWarn('observation: soft yield failed, revoking control: %s', error)
    }
  }
  if (!softYielded) {
    if (!targetSid || targetSid === deps.currentTakeoverSessionId()) deps.retireTakeover()
    if (targetSid) deps.revokeControlSession(targetSid)
    else {
      const revoked = new Set(deps.revokeAllControlSessions())
      for (const id of deps.collectCandidateSessions()) {
        if (!revoked.has(id)) deps.revokeControlSession(id)
      }
    }
  }
  deps.publishCoDriveState({ active: false, sessionId: targetSession ?? deps.currentCoDriveSessionId(), phase: 'paused', reason })
  let modifierStatus: CoDriveInterruptReceipt['modifierStatus'] = 'unconfirmed'
  if (deps.onCoDriveInterrupt) {
    try {
      const release = await deps.onCoDriveInterrupt({
        ...pickDefined({ sessionId: targetSession }), reason, mode: softYielded ? 'soft_yield' : 'hard_revoke',
      })
      if (release === true) modifierStatus = 'confirmed'
      else if (release === 'not_needed') modifierStatus = 'not_needed'
    } catch (error) {
      deps.logWarn('observation: onCoDriveInterrupt modifier release failed: %s', error)
    }
  }
  return {
    interrupted: true,
    elapsedMs: Number((performance.now() - startedAt).toFixed(2)),
    releasedModifiers: modifierStatus === 'confirmed',
    modifierStatus,
    ...pickDefined({ requestId: input.requestId, takeoverId: input.takeoverId, softYielded: softYielded || undefined }),
  }
}

/** Lease-scoped idempotency & retry tracker for CoDrive hardware interruption receipts. */
export class CoDriveInterruptTracker {
  readonly #interrupts = new Map<string, {
    promise: Promise<CoDriveInterruptReceipt>
    status: 'pending' | 'confirmed' | 'unconfirmed'
  }>()
  readonly #retryable = new Set<string>()

  /** Clear pending retry markers whenever a new CoDrive takeover lease begins. */
  clearRetryable(): void {
    this.#retryable.clear()
  }

  /** Deduplicate transport retries and allow bounded retries when modifier release stayed unconfirmed. */
  execute(
    input: CoDriveInterruptInput,
    activeTakeover: { readonly id: string; readonly sessionId: SessionId } | undefined,
    applyInterrupt: () => Promise<CoDriveInterruptReceipt>,
  ): Promise<CoDriveInterruptReceipt> {
    const { requestId, takeoverId } = input
    if (!requestId && !takeoverId) return applyInterrupt()
    if (!requestId || !takeoverId || !input.sessionId || requestId.length > 80 || takeoverId.length > 80) {
      return Promise.reject(new Error('中断请求缺少有效的任务或请求标识。'))
    }
    const key = JSON.stringify([input.sessionId, takeoverId, requestId, input.reason, input.mode])
    const mismatchedActive = activeTakeover !== undefined
      && (activeTakeover.id !== takeoverId || activeTakeover.sessionId !== input.sessionId)
    const prior = this.#interrupts.get(key)
    if (prior) {
      // Reuse in-flight or confirmed receipts; if a newer takeover already started, return the prior receipt without touching it.
      if (prior.status !== 'unconfirmed' || mismatchedActive) return prior.promise
      this.#interrupts.delete(key)
    }
    const isRetryAfterUnconfirmed = prior !== undefined || this.#retryable.has(key)
    if (mismatchedActive || (activeTakeover === undefined && input.reason !== 'panic' && !isRetryAfterUnconfirmed)) {
      return Promise.resolve({
        interrupted: false, elapsedMs: 0, releasedModifiers: false, modifierStatus: 'unconfirmed', requestId, takeoverId,
      })
    }
    this.#retryable.delete(key)
    const markRetryable = (): void => {
      if (this.#retryable.size >= 32) {
        const oldestRetry = this.#retryable.values().next().value
        if (oldestRetry !== undefined) this.#retryable.delete(oldestRetry)
      }
      this.#retryable.add(key)
    }
    const entry: { promise: Promise<CoDriveInterruptReceipt>; status: 'pending' | 'confirmed' | 'unconfirmed' } = {
      promise: Promise.resolve({ interrupted: false, elapsedMs: 0, releasedModifiers: false, modifierStatus: 'unconfirmed' }),
      status: 'pending',
    }
    entry.promise = applyInterrupt().then(
      (receipt) => {
        if (receipt.modifierStatus === 'confirmed' || receipt.modifierStatus === 'not_needed') {
          entry.status = 'confirmed'
        } else {
          entry.status = 'unconfirmed'
          markRetryable()
        }
        return receipt
      },
      (error: unknown) => {
        if (this.#interrupts.get(key) === entry) this.#interrupts.delete(key)
        markRetryable()
        throw error
      },
    )
    if (this.#interrupts.size >= 32) {
      const oldest = this.#interrupts.keys().next().value
      if (oldest !== undefined) this.#interrupts.delete(oldest)
    }
    this.#interrupts.set(key, entry)
    return entry.promise
  }
}
