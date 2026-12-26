/**
 * Per-session soft-interrupt coordinator for mid-task user redirection (`voice_barge_in` | `user_steer`).
 * Halts an active in-flight desktop control action or batch WITHOUT revoking Tier-2 desktop control consent,
 * returning a structured non-error receipt so the model pivots immediately to the user's new instruction.
 * @module @deepseek-ai/dsh-avenlo-observation/src/in-flight-redirect
 */

import { SessionId } from '@deepseek-ai/dsh-session'
import { ObservationError } from './types.ts'
import type {
  BatchStepReceipt,
  ControlRedirectReason,
  CoordinateSpace,
  MouseSpeedProfile,
  ObservationControlReceipt,
  ObservationRiskTier,
} from './types.ts'
import { isPlainObject, reportObservationUnexpectedFallback } from './ui-tree-utils.ts'

export type { ControlRedirectReason }

/** Mandatory model-facing hint emitted on soft-redirected desktop control receipts. */
export const REDIRECT_DIAGNOSTIC_HINT =
  '用户已通过语音或文字中途打断当前桌面操作，请立即按最新指令转向执行，无需重新请求控制授权。'

const PASSIVE_WATCH_FRAME_MARKER = '[已授权观察缓冲关键帧'

/** Active registration handle for one in-flight desktop control action or batch. */
export interface InFlightControlHandle {
  /** Signal aborted exclusively when {@link InFlightControlRedirector.redirect} triggers for this session. */
  readonly signal: AbortSignal
  /** Return the redirection reason once soft-aborted, or `undefined` while running/completed normally. */
  readonly getReason: () => ControlRedirectReason | undefined
  /** Idempotent disposer releasing this in-flight registration in a `finally` block. */
  readonly done: () => void
}

/** Optional lifecycle hooks wired into {@link InFlightControlRedirector}. */
export interface InFlightControlRedirectorOptions {
  /** Invoked whenever {@link InFlightControlRedirector.redirect} interrupts at least one active control call. */
  readonly onRedirect?: (sessionId: SessionId, reason: ControlRedirectReason) => void
  /** Invoked whenever `isInFlight(sessionId)` transitions between `true` and `false`. */
  readonly onStateChange?: (sessionId: SessionId, inFlight: boolean) => void
}

/** Kind of in-flight control registration: `'input'` mutates OS state; `'plan'` wraps a streaming planner loop. */
export type InFlightEntryKind = 'input' | 'plan'

interface InFlightEntry {
  readonly ctrl: AbortController
  readonly kind: InFlightEntryKind
  reason: ControlRedirectReason | undefined
}

/**
 * Coordinates per-session soft mid-task interruption of active desktop control actions.
 * Only {@link redirect} ever aborts an entry's `AbortController`, ensuring hard revocations and
 * session teardowns remain strictly distinguishable from soft user redirections.
 */
export class InFlightControlRedirector {
  private readonly activeBySession = new Map<SessionId, Set<InFlightEntry>>()
  private readonly listeners = new Set<(sessionId: SessionId, inFlight: boolean) => void>()
  private disposed = false

  constructor(private readonly options: InFlightControlRedirectorOptions = {}) {}

  private hasRunningEntry(sessionId: SessionId): boolean {
    const entries = this.activeBySession.get(sessionId)
    if (entries === undefined || entries.size === 0) return false
    for (const entry of entries) {
      if (!entry.ctrl.signal.aborted) return true
    }
    return false
  }

  private notifyStateChange(sessionId: SessionId, inFlight: boolean): void {
    try {
      this.options.onStateChange?.(sessionId, inFlight)
    } catch (error: unknown) {
      reportObservationUnexpectedFallback('in-flight-redirect onStateChange hook failed', error, 'policy')
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(sessionId, inFlight)
      } catch (error: unknown) {
        reportObservationUnexpectedFallback('in-flight-redirect state listener failed', error, 'policy')
      }
    }
  }

  /**
   * Register an active in-flight control action/batch for `sessionId`.
   * Callers MUST invoke `handle.done()` inside a `finally` block.
   * @param sessionId - Root session executing the desktop control action.
   * @param kind - Registration kind (`'input'` for OS mutations or `'plan'` for planner loops).
   * @returns Handle exposing the soft-redirect `AbortSignal`, reason accessor, and `done()` disposer.
   */
  begin(sessionId: SessionId, kind: InFlightEntryKind = 'input'): InFlightControlHandle {
    const entry: InFlightEntry = {
      ctrl: new AbortController(),
      kind,
      reason: undefined,
    }
    if (this.disposed) {
      return {
        signal: entry.ctrl.signal,
        getReason: () => entry.reason,
        done: () => {},
      }
    }

    const wasInFlight = this.hasRunningEntry(sessionId)
    let entries = this.activeBySession.get(sessionId)
    if (entries === undefined) {
      entries = new Set<InFlightEntry>()
      this.activeBySession.set(sessionId, entries)
    }
    entries.add(entry)
    if (!wasInFlight) {
      this.notifyStateChange(sessionId, true)
    }

    let released = false
    return {
      signal: entry.ctrl.signal,
      getReason: () => entry.reason,
      done: () => {
        if (released) return
        released = true
        const prevInFlight = this.hasRunningEntry(sessionId)
        const current = this.activeBySession.get(sessionId)
        if (current !== undefined) {
          current.delete(entry)
          if (current.size === 0) {
            this.activeBySession.delete(sessionId)
          }
        }
        if (prevInFlight && !this.hasRunningEntry(sessionId)) {
          this.notifyStateChange(sessionId, false)
        }
      },
    }
  }

  /**
   * Check whether a desktop control action or batch is currently in flight for `sessionId`.
   * @param sessionId - Root session identifier.
   * @returns `true` when at least one un-interrupted control action is active for the session.
   */
  isInFlight(sessionId: string): boolean {
    if (this.disposed) return false
    const trimmed = sessionId.trim()
    if (trimmed.length === 0) return false
    return this.hasRunningEntry(SessionId(trimmed))
  }

  /**
   * Check whether any control call (including a recently aborted call whose native driver has not yet settled via `done()`)
   * is still active for `sessionId`. Concurrency gates use this to prevent overlapping native OS input after redirection.
   * @param sessionId - Root session identifier.
   * @returns `true` when at least one registered control entry has not yet settled.
   */
  hasUnsettled(sessionId: string): boolean {
    if (this.disposed) return false
    const trimmed = sessionId.trim()
    if (trimmed.length === 0) return false
    const entries = this.activeBySession.get(SessionId(trimmed))
    return entries !== undefined && entries.size > 0
  }

  /**
   * Check whether any native OS input dispatch (`kind === 'input'`) is still unsettled for `sessionId`.
   * Planner-level registrations (`kind === 'plan'`) remain interruptible via {@link redirect} without
   * self-blocking their own child input dispatches.
   * @param sessionId - Root session identifier.
   * @returns `true` when at least one `'input'` entry has not yet settled.
   */
  hasUnsettledInput(sessionId: string): boolean {
    if (this.disposed) return false
    const trimmed = sessionId.trim()
    if (trimmed.length === 0) return false
    const entries = this.activeBySession.get(SessionId(trimmed))
    if (entries === undefined || entries.size === 0) return false
    for (const entry of entries) {
      if (entry.kind === 'input') return true
    }
    return false
  }

  /**
   * Soft-interrupt any in-flight desktop control action for `sessionId` without revoking control consent.
   * @param sessionId - Root session identifier to redirect.
   * @param reason - Channel initiating the redirection (`'voice_barge_in'` or `'user_steer'`).
   * @returns `true` iff an in-flight control action was active and aborted.
   */
  redirect(sessionId: SessionId, reason: ControlRedirectReason): boolean {
    if (this.disposed) return false
    const entries = this.activeBySession.get(sessionId)
    if (entries === undefined || entries.size === 0) return false

    const running: InFlightEntry[] = []
    for (const entry of entries) {
      if (!entry.ctrl.signal.aborted) {
        running.push(entry)
      }
    }
    if (running.length === 0) return false

    const abortError = new ObservationError(
      'ABORTED',
      `observation: 控制操作已因用户中途转向 (${reason}) 软中断`,
    )
    for (const entry of running) {
      entry.reason = reason
      entry.ctrl.abort(abortError)
    }
    try {
      this.options.onRedirect?.(sessionId, reason)
    } catch (error: unknown) {
      reportObservationUnexpectedFallback('in-flight-redirect onRedirect hook failed', error, 'policy')
    }
    this.notifyStateChange(sessionId, false)
    return true
  }

  /**
   * Subscribe to per-session `inFlight` state transitions (`true` <-> `false`).
   * @param listener - Callback notified with `(sessionId, inFlight)`.
   * @returns Idempotent unsubscribe callback.
   */
  subscribe(listener: (sessionId: SessionId, inFlight: boolean) => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Drop tracking state for one session (for example on teardown or hard revocation)
   * without triggering a soft-redirect abort signal.
   * @param sessionId - Root session identifier being cleared.
   */
  clearSession(sessionId: SessionId): void {
    const wasInFlight = this.hasRunningEntry(sessionId)
    this.activeBySession.delete(sessionId)
    if (wasInFlight) {
      this.notifyStateChange(sessionId, false)
    }
  }

  /**
   * Drop tracking state across all sessions without triggering soft-redirect abort signals.
   */
  clearAll(): void {
    const activeIds: SessionId[] = []
    for (const sessionId of this.activeBySession.keys()) {
      if (this.hasRunningEntry(sessionId)) {
        activeIds.push(sessionId)
      }
    }
    this.activeBySession.clear()
    for (const sessionId of activeIds) {
      this.notifyStateChange(sessionId, false)
    }
  }

  /**
   * Dispose the redirector and clear all session entries and subscribers on plugin unload.
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.activeBySession.clear()
    this.listeners.clear()
  }
}

function extractMessageTextParts(content: unknown): readonly string[] {
  if (typeof content === 'string') {
    const trimmed = content.trim()
    return trimmed.length > 0 ? [trimmed] : []
  }
  if (!Array.isArray(content)) return []
  const parts: string[] = []
  for (const block of content) {
    if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') {
      const trimmed = block.text.trim()
      if (trimmed.length > 0) parts.push(trimmed)
    }
  }
  return parts
}

/**
 * Determine whether an item inserted into `agent/inbox/spliced` (`target: 'next-step'`) represents
 * a genuine user-authored text steer or voice delegation that should soft-redirect an active desktop action,
 * while ignoring passive `[已授权观察缓冲关键帧` system attachments and unrelated plugin messages.
 * @param msg - Candidate `UserMessage` item from `event.data.inserted`.
 * @returns `true` when the message is an active user or voice redirection instruction.
 */
export function isUserRedirectInboxMessage(msg: unknown): boolean {
  if (!isPlainObject(msg)) return false
  if ('role' in msg && msg.role !== undefined && msg.role !== 'user') return false
  const source = msg.source
  if (!isPlainObject(source) || typeof source.kind !== 'string') return false

  const textParts = extractMessageTextParts(msg.content)
  if (source.kind === 'user') {
    if (source.skydiveContinuation === true) return false
    if (textParts.length > 0 && textParts.every(part => part.startsWith(PASSIVE_WATCH_FRAME_MARKER))) {
      return false
    }
    return true
  }
  if (source.kind === 'avenlo-voice') {
    if (textParts.length === 0) return false
    return textParts.some(part => !part.startsWith(PASSIVE_WATCH_FRAME_MARKER))
  }
  return false
}

/** Parameters constructing a non-error soft-redirection control receipt. */
export interface RedirectControlReceiptInput {
  readonly reason: ControlRedirectReason
  readonly coordinateSpace: CoordinateSpace
  readonly deliveryMode: 'background' | 'foreground'
  readonly riskTier: ObservationRiskTier
  readonly mouseSpeed: MouseSpeedProfile
  readonly cornerFailSafe: boolean
  readonly batch?: {
    readonly totalSteps: number
    readonly completedSteps: readonly BatchStepReceipt[]
  }
}

/**
 * Build the structured non-error receipt returned when a desktop control action or batch is
 * soft-interrupted by a mid-task user redirect while preserving Tier-2 control consent.
 * @param input - Effective dispatch metadata and optional partial batch progress.
 * @returns Structured {@link ObservationControlReceipt} with `redirected: true`.
 */
export function buildRedirectControlReceipt(input: RedirectControlReceiptInput): ObservationControlReceipt {
  return {
    performed: 'interrupted_for_redirect',
    redirected: true,
    redirectReason: input.reason,
    coordinateSpace: input.coordinateSpace,
    deliveryMode: input.deliveryMode,
    riskTier: input.riskTier,
    mouseSpeed: input.mouseSpeed,
    cornerFailSafe: input.cornerFailSafe,
    ...(input.batch === undefined
      ? {}
      : {
        batchSucceeded: false,
        totalSteps: input.batch.totalSteps,
        completedCount: input.batch.completedSteps.length,
        completedSteps: [...input.batch.completedSteps],
      }),
    diagnosticHint: REDIRECT_DIAGNOSTIC_HINT,
  }
}

/**
 * Execute a control action task under a soft-redirect guard: if the task completes or throws
 * while `isSoftRedirect()` is `true` (meaning user soft redirection aborted the in-flight handle
 * while hard consent/session/caller signals remain intact), returns the structured non-error
 * redirection receipt instead of throwing `ABORTED`.
 * @param options - Soft-redirect classifier and structured receipt builder.
 * @param task - Asynchronous control execution callback.
 * @returns Normal control receipt or non-error soft-redirection receipt.
 */
export async function runWithSoftRedirectGuard(
  options: {
    readonly isSoftRedirect: () => boolean
    readonly buildReceipt: () => ObservationControlReceipt
  },
  task: () => Promise<ObservationControlReceipt>,
): Promise<ObservationControlReceipt> {
  try {
    const receipt = await task()
    return options.isSoftRedirect() ? options.buildReceipt() : receipt
  } catch (error: unknown) {
    if (options.isSoftRedirect()) {
      return options.buildReceipt()
    }
    throw error
  }
}

/**
 * Create a per-session mid-task redirection dispatcher coordinating {@link InFlightControlRedirector},
 * non-blocking hardware modifier release, CoDrive pause cue publishing, and immediate live-vision refresh.
 * @param deps - Runtime redirector, modifier-release, CoDrive publisher, and live-vision refresh hooks.
 * @returns Dispatcher returning `true` iff an in-flight control action was interrupted.
 */
export function createSessionControlRedirectHandler(deps: {
  readonly redirector: InFlightControlRedirector
  readonly releaseModifiers: () => void
  readonly publishCoDrivePaused: (sessionId: SessionId, reason: ControlRedirectReason) => void
  readonly requestImmediateRefresh: (sessionId: SessionId) => void
}): (sessionId: SessionId, reason: ControlRedirectReason) => boolean {
  return (sessionId, reason) => {
    const redirected = deps.redirector.redirect(sessionId, reason)
    if (!redirected) return false
    deps.releaseModifiers()
    deps.publishCoDrivePaused(sessionId, reason)
    deps.requestImmediateRefresh(sessionId)
    return true
  }
}
