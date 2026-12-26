/**
 * Replannable workflow-boundary evaluator for ambient companion nudges.
 * Supports silent context-shift withdrawal, deep-flow hold protection,
 * explicit workflow-boundary draining, and peripheral-glow presentation hints.
 */

/** Presentation channel hint for non-intrusive ambient nudges. */
export type AmbientPresentationMode = 'peripheral-glow' | 'bubble'

/** Candidate shape accepted by {@link evaluateBoundaryDelivery} and {@link replanAmbientQueue}. */
export interface ReplannableAmbientCandidate {
  readonly id: string
  readonly category: string
  readonly dedupeKey?: string
  readonly sessionId?: string | null
  readonly text: string
  readonly createdAt?: number
  readonly expiresAt?: number
  /** Optional context fingerprint captured when this ambient nudge was queued. */
  readonly contextFingerprint?: string
  /** When `true`, hold delivery until an explicit workflow boundary transition occurs. */
  readonly requireWorkflowBoundary?: boolean
  /** Preferred visual presentation channel (`'peripheral-glow'` or `'bubble'`). */
  readonly presentationMode?: AmbientPresentationMode
  readonly payload?: Record<string, unknown>
}

/** Live user/activity context evaluated when replanning queued ambient nudges. */
export interface AmbientLiveContext {
  /** Current workspace/application fingerprint; mismatches trigger silent withdrawal. */
  readonly fingerprint?: string
  /** True while the user is continuously typing, coding, or otherwise in mid-flow focus. */
  readonly inDeepFlow?: boolean
  /** True when an explicit workflow boundary transition just occurred. */
  readonly atWorkflowBoundary?: boolean
  /** Soft preference for peripheral-glow delivery over modal/popup bubbles. */
  readonly preferPeripheralGlow?: boolean
  /** Optional evaluation clock in Unix milliseconds for TTL expiry pruning. */
  readonly nowMs?: number
}

/** Delivery disposition produced for a single ambient candidate. */
export type BoundaryDeliveryAction = 'deliver' | 'hold' | 'withdraw'

/** Machine-readable rationale explaining a {@link BoundaryDeliveryEvaluation}. */
export type BoundaryDecisionReason =
  | 'ready'
  | 'boundary-transition'
  | 'expired'
  | 'context-shifted'
  | 'deep-flow-protected'
  | 'awaiting-boundary'

/** Per-candidate boundary evaluation output preserving input identity. */
export interface BoundaryDeliveryEvaluation<
  T extends ReplannableAmbientCandidate = ReplannableAmbientCandidate,
> {
  readonly candidate: T
  readonly action: BoundaryDeliveryAction
  readonly reason: BoundaryDecisionReason
  readonly resolvedPresentation: AmbientPresentationMode
  readonly peripheralGlowHint: boolean
}

/** Partitioned queue outcome produced by {@link replanAmbientQueue}. */
export interface ReplannedAmbientQueueResult<
  T extends ReplannableAmbientCandidate = ReplannableAmbientCandidate,
> {
  /** Candidates cleared for immediate emission under the current context. */
  readonly deliver: readonly T[]
  /** Candidates retained in queue pending deep-flow exit or a workflow boundary. */
  readonly held: readonly T[]
  /** Candidates silently withdrawn (context fingerprint drift or TTL expiry). */
  readonly withdrawn: readonly T[]
  /** Identifiers of all silently withdrawn candidates (`withdrawn.map(c => c.id)`). */
  readonly withdrawnIds: readonly string[]
  /** Identifiers of active (`deliver` or `held`) candidates carrying a peripheral-glow presentation hint. */
  readonly peripheralGlowIds: readonly string[]
  /** Full per-candidate decisions preserving input queue order. */
  readonly decisions: readonly BoundaryDeliveryEvaluation<T>[]
}

function normalizeFingerprint(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function resolveDefaultPresentation(
  candidate: ReplannableAmbientCandidate,
  liveContext: AmbientLiveContext,
): AmbientPresentationMode {
  if (candidate.presentationMode === 'peripheral-glow' || liveContext.preferPeripheralGlow === true) {
    return 'peripheral-glow'
  }
  return candidate.presentationMode ?? 'bubble'
}

/**
 * Evaluate a single queued ambient nudge against live user context:
 * - Expired items or items whose `contextFingerprint` no longer matches `liveContext.fingerprint`
 *   are silently withdrawn (`action: 'withdraw'`).
 * - Explicit workflow boundary transitions (`liveContext.atWorkflowBoundary === true`) release
 *   boundary-gated candidates immediately (`action: 'deliver'`, `reason: 'boundary-transition'`).
 * - Active deep flow (`liveContext.inDeepFlow === true` without boundary) holds boundary-gated
 *   candidates (`requireWorkflowBoundary: true`) and routes un-gated nudges to peripheral-glow
 *   (`peripheralGlowHint: true`) so mid-flow focus is never interrupted by popups.
 *
 * @param candidate - Queued ambient nudge descriptor.
 * @param liveContext - Live workspace/flow context snapshot.
 * @returns Structured delivery, hold, or silent-withdrawal evaluation.
 */
export function evaluateBoundaryDelivery<T extends ReplannableAmbientCandidate>(
  candidate: T,
  liveContext: AmbientLiveContext = {},
): BoundaryDeliveryEvaluation<T> {
  const defaultPresentation = resolveDefaultPresentation(candidate, liveContext)
  const defaultGlow = defaultPresentation === 'peripheral-glow'

  const nowMs = liveContext.nowMs
  if (
    nowMs !== undefined
    && Number.isFinite(nowMs)
    && candidate.expiresAt !== undefined
    && Number.isFinite(candidate.expiresAt)
    && candidate.expiresAt <= nowMs
  ) {
    return {
      candidate,
      action: 'withdraw',
      reason: 'expired',
      resolvedPresentation: defaultPresentation,
      peripheralGlowHint: defaultGlow,
    }
  }

  const candidateFp = normalizeFingerprint(candidate.contextFingerprint)
  if (candidateFp !== undefined && liveContext.fingerprint !== undefined) {
    const liveFp = liveContext.fingerprint.trim()
    if (liveFp !== candidateFp) {
      return {
        candidate,
        action: 'withdraw',
        reason: 'context-shifted',
        resolvedPresentation: defaultPresentation,
        peripheralGlowHint: defaultGlow,
      }
    }
  }

  if (liveContext.atWorkflowBoundary === true) {
    return {
      candidate,
      action: 'deliver',
      reason: 'boundary-transition',
      resolvedPresentation: defaultPresentation,
      peripheralGlowHint: defaultGlow,
    }
  }

  if (liveContext.inDeepFlow === true) {
    if (candidate.requireWorkflowBoundary === true) {
      return {
        candidate,
        action: 'hold',
        reason: 'deep-flow-protected',
        resolvedPresentation: 'peripheral-glow',
        peripheralGlowHint: true,
      }
    }
    return {
      candidate,
      action: 'deliver',
      reason: 'ready',
      resolvedPresentation: 'peripheral-glow',
      peripheralGlowHint: true,
    }
  }

  if (candidate.requireWorkflowBoundary === true) {
    return {
      candidate,
      action: 'hold',
      reason: 'awaiting-boundary',
      resolvedPresentation: defaultPresentation,
      peripheralGlowHint: defaultGlow,
    }
  }

  return {
    candidate,
    action: 'deliver',
    reason: 'ready',
    resolvedPresentation: defaultPresentation,
    peripheralGlowHint: defaultGlow,
  }
}

/**
 * Replan a queue of ambient nudge candidates against live user context, partitioning candidates
 * into `deliver`, `held`, and silently `withdrawn` buckets alongside `withdrawnIds` and
 * `peripheralGlowIds` hints.
 *
 * @param candidates - Queued ambient candidates in FIFO order.
 * @param liveContext - Live workspace, deep-flow, and boundary snapshot.
 * @returns Partitioned queue outcome and per-candidate evaluations.
 */
export function replanAmbientQueue<T extends ReplannableAmbientCandidate>(
  candidates: readonly T[],
  liveContext: AmbientLiveContext = {},
): ReplannedAmbientQueueResult<T> {
  const deliver: T[] = []
  const held: T[] = []
  const withdrawn: T[] = []
  const withdrawnIds: string[] = []
  const peripheralGlowIds: string[] = []
  const decisions: BoundaryDeliveryEvaluation<T>[] = []

  for (const candidate of candidates) {
    const decision = evaluateBoundaryDelivery(candidate, liveContext)
    decisions.push(decision)
    if (decision.action === 'withdraw') {
      withdrawn.push(candidate)
      withdrawnIds.push(candidate.id)
      continue
    }
    if (decision.peripheralGlowHint) {
      peripheralGlowIds.push(candidate.id)
    }
    if (decision.action === 'hold') {
      held.push(candidate)
    } else {
      deliver.push(candidate)
    }
  }

  return {
    deliver,
    held,
    withdrawn,
    withdrawnIds,
    peripheralGlowIds,
    decisions,
  }
}
