/**
 * Verification Plane: asynchronous post-input verification bound to the exact `requestId`
 * of a fast `input_ack`. Separates OS input delivery (`input_ack`) from observable visual/UIA
 * changes (`verified` / `unknown`), runs post-action ROI/thumbnail/UIA/fused-screenshot probes
 * off the critical input path, invalidates stale capabilities on scene change, and NEVER retries input.
 * Strictly instance-owned (zero singletons, zero module-level `WeakMap`s).
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-input-verify
 */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { readEncodedImageDimensions, type EncodedImageDimensions } from './capture-geometry-utils.ts'
import type { CachedScreenshotEntry, ObservationCaptureStore } from './capture-store.ts'
import { normalizeObservationTarget } from './consent.ts'
import { SKYDIVE_CAPTURE_MAX_DIMENSION } from './frame-budget.ts'
import { isSameFrameEntry, patchFrameSha256 } from './frame-snapshot.ts'
import { isAbortOrTimeoutError, pickDefined, sanitizeSecurityError } from './internal-utils.ts'
import {
  captureFusedPostActionScreenshot,
  DEFAULT_FUSED_SETTLE_MS,
  resolveAdaptiveFusedSettleMs,
  type FusedScreenshotMode,
} from './skydive-fast-act.ts'
import type { SkydiveSecurityGuardSink } from './skydive-security.ts'
import type { ObservationStateRegistry } from './state.ts'
import {
  DIRTY_RECT_HASH_TIMEOUT_MS,
  KEYBOARD_FULLSCREEN_MAD_THRESHOLD,
  resolvePostActionDiff,
  type ActionVerificationBaseline,
} from './tools-verify-roi.ts'
import type {
  CaptureGeometry,
  ObservationBackend,
  OcrProvider,
  PostActionDiff,
  RoiDiffResult,
  StableWindowHandle,
} from './types.ts'
import { waitWithAbortSignal } from './ui-tree-utils.ts'

/** Structured outcome emitted asynchronously by the Verification Plane for one `requestId`. */
export type SkydiveVerificationOutcome =
  | {
    readonly status: 'verified'
    readonly requestId: string
    readonly changed: boolean
    readonly verificationSource: 'roi' | 'mad' | 'uia' | 'mad-and-uia'
    readonly visualDiffMad?: number
    readonly roiDiff?: RoiDiffResult
    readonly activeWindowAfter?: string
    readonly focusedElementAfter?: string
    readonly verificationStartAt: number
    readonly verificationDoneAt: number
    readonly screenshotRef?: ImageAttachmentRef
    readonly captureGeometry?: CaptureGeometry
    readonly fusedCaptureMs?: number
    readonly fusedScreenshotMode?: FusedScreenshotMode
    readonly fusedScreenshotOmittedReason?: string
    readonly elementsText?: string
  }
  | {
    readonly status: 'unknown'
    readonly requestId: string
    readonly reason: 'verification_timeout' | 'verification_unavailable' | 'aborted'
    readonly verificationStartAt: number
    readonly verificationDoneAt: number
    readonly screenshotRef?: ImageAttachmentRef
    readonly captureGeometry?: CaptureGeometry
    readonly fusedCaptureMs?: number
    readonly fusedScreenshotMode?: FusedScreenshotMode
    readonly fusedScreenshotOmittedReason?: string
    readonly elementsText?: string
  }

/** Request payload scheduling asynchronous verification after `input_ack`. */
export interface ScheduleInputVerificationRequest {
  readonly requestId: string
  readonly sessionId: SessionId
  readonly targetLabel: string
  readonly actionKind: string
  readonly deliveredAt: number
  readonly baseline?: ActionVerificationBaseline
  readonly targetWindowHandle?: StableWindowHandle
  readonly skipUiaProbe?: boolean
  readonly settleMs?: number
  readonly fusedScreenshotMode?: Exclude<FusedScreenshotMode, 'none'>
  readonly matchPriorDimension?: boolean
  readonly skydive?: boolean
  readonly signal: AbortSignal
  readonly onTimings?: (patch: { readonly verification_start_at?: number; readonly verification_done_at?: number }) => void
}

/** Dependencies wiring one observation-plugin-scoped {@link SkydiveInputVerificationService}. */
export interface SkydiveInputVerificationDeps {
  readonly ctx: Context
  readonly resolveBackend: () => ObservationBackend
  readonly getCaptureStore: () => ObservationCaptureStore | undefined
  readonly getGuardStore: () => SkydiveSecurityGuardSink | undefined
  readonly states?: ObservationStateRegistry
  readonly getOcrProvider?: () => OcrProvider | undefined
  readonly onSceneChanged?: (sessionId: SessionId, outcome: SkydiveVerificationOutcome) => void
  readonly onSecurityScanned?: (sessionId: SessionId, targetLabel: string) => void
  readonly now?: () => number
  readonly maxRetainedRecords?: number
}

const DEFAULT_MAX_RETAINED_RECORDS = 128

interface VerificationRecord {
  readonly requestId: string
  readonly sessionId: SessionId
  readonly promise: Promise<SkydiveVerificationOutcome>
  outcome?: SkydiveVerificationOutcome
}

/**
 * Instance-scoped Verification Plane executing asynchronous post-action visual/UIA/screenshot
 * verification correlated by `requestId` without ever blocking `input_ack` or retrying input.
 */
export class SkydiveInputVerificationService {
  private readonly records = new Map<string, VerificationRecord>()
  private readonly maxRetained: number

  constructor(private readonly deps: SkydiveInputVerificationDeps) {
    this.maxRetained = deps.maxRetainedRecords ?? DEFAULT_MAX_RETAINED_RECORDS
  }

  private now(): number {
    return this.deps.now === undefined ? performance.now() : this.deps.now()
  }

  /**
   * Schedule asynchronous verification immediately after `input_ack` without delaying the caller.
   * Returns a handle carrying the exact same `requestId` and settlement promise.
   * @param request - Verification request bound to one fast-path `input_ack`.
   * @returns Handle exposing the correlated `requestId` and asynchronous verification outcome promise.
   */
  schedule(request: ScheduleInputVerificationRequest): {
    readonly requestId: string
    readonly promise: Promise<SkydiveVerificationOutcome>
  } {
    const captureStore = this.deps.getCaptureStore()
    const lastShot = captureStore?.getLastScreenshot(request.sessionId)
    const priorTargetKey = lastShot?.targetKey
    const priorRawDimensions: EncodedImageDimensions | undefined = lastShot !== undefined && lastShot.png.byteLength > 0
      ? (readEncodedImageDimensions(lastShot.png)
        ?? (lastShot.geometry !== undefined
          ? { width: lastShot.geometry.outputWidth, height: lastShot.geometry.outputHeight }
          : undefined))
      : undefined
    const priorSha256 = lastShot !== undefined && lastShot.png.byteLength > 0 ? lastShot.sha256 : undefined
    const deferredPriorShot = priorSha256 === undefined && lastShot !== undefined && lastShot.png.byteLength > 0
      ? lastShot
      : undefined
    const promise = this.runVerification(request, priorTargetKey, priorSha256, priorRawDimensions, deferredPriorShot)
    const record: VerificationRecord = {
      requestId: request.requestId,
      sessionId: request.sessionId,
      promise,
    }
    this.records.set(request.requestId, record)
    while (this.records.size > this.maxRetained) {
      const oldest = this.records.keys().next().value
      if (oldest === undefined) break
      this.records.delete(oldest)
    }
    void promise.then((outcome) => {
      record.outcome = outcome
    })
    return { requestId: request.requestId, promise }
  }

  private async runVerification(
    request: ScheduleInputVerificationRequest,
    priorTargetKey: string | undefined,
    initialPriorSha256: string | undefined,
    priorRawDimensions: EncodedImageDimensions | undefined,
    deferredPriorShot: CachedScreenshotEntry | undefined,
  ): Promise<SkydiveVerificationOutcome> {
    // Yield one microtask so fast-path `input_ack` always returns to callers strictly before verification starts.
    await Promise.resolve()
    const verificationStartAt = this.now()
    request.onTimings?.({ verification_start_at: verificationStartAt })

    const { requestId, sessionId, targetLabel, actionKind, deliveredAt, baseline, signal } = request
    const isAborted = (): boolean => signal.aborted
    if (isAborted()) {
      const verificationDoneAt = this.now()
      request.onTimings?.({ verification_done_at: verificationDoneAt })
      return { status: 'unknown', requestId, reason: 'aborted', verificationStartAt, verificationDoneAt }
    }

    const captureStore = this.deps.getCaptureStore()
    let priorSha256 = initialPriorSha256
    if (priorSha256 === undefined && deferredPriorShot !== undefined) {
      const currentShot = captureStore?.getLastScreenshot(sessionId)
      if (isSameFrameEntry(currentShot, deferredPriorShot)) {
        if (currentShot?.sha256 !== undefined) {
          priorSha256 = currentShot.sha256
        } else {
          priorSha256 = createHash('sha256').update(deferredPriorShot.png).digest('hex')
          if (captureStore !== undefined) patchFrameSha256(captureStore, sessionId, deferredPriorShot, priorSha256)
        }
      }
    }

    const backend = this.deps.resolveBackend()
    const isKeyboardFullscreenAction = baseline?.roi === undefined
      && (actionKind === 'press_key' || actionKind === 'hotkey' || actionKind === 'type_text')
    const probeOptions = {
      ...(request.skipUiaProbe === true ? { skipUiaProbe: true } : {}),
      ...(isKeyboardFullscreenAction ? { madThreshold: KEYBOARD_FULLSCREEN_MAD_THRESHOLD } : {}),
      ...pickDefined({ targetWindowHandle: request.targetWindowHandle }),
    }

    const fgProcessName = request.targetWindowHandle?.processName
      || captureStore?.getLastWindows(sessionId).find(w => w.isForeground === true)?.processName
    const effectiveSettleMs = resolveAdaptiveFusedSettleMs({
      actionKind,
      ...(request.settleMs === undefined ? {} : { explicitSettleMs: request.settleMs }),
      ...(fgProcessName === undefined ? {} : { activeProcessName: fgProcessName }),
      ...(baseline?.activeWindow === undefined ? {} : { activeWindowLabel: baseline.activeWindow }),
    })
    const hasBaselineProbes = baseline !== undefined && (
      baseline.roi !== undefined
      || baseline.luma !== undefined
      || baseline.activeWindow !== undefined
      || baseline.focusedElement !== undefined
    )
    const skydiveFused = request.skydive === true
    const skydiveFusedSettleMs = request.settleMs ?? DEFAULT_FUSED_SETTLE_MS
    const canEarlyExitSettle = !skydiveFused
      && request.settleMs === undefined
      && effectiveSettleMs > DEFAULT_FUSED_SETTLE_MS
      && hasBaselineProbes

    let earlySettleReleased = false
    let releaseEarlySettle: (() => void) | undefined
    let sharedSettlePromise: Promise<void> | undefined
    const triggerEarlySettle = (): void => {
      earlySettleReleased = true
      releaseEarlySettle?.()
    }
    const getSharedSettle = (): Promise<void> => {
      if (sharedSettlePromise === undefined) {
        const targetWaitMs = skydiveFused ? skydiveFusedSettleMs : effectiveSettleMs
        const remaining = targetWaitMs - (this.now() - deliveredAt)
        const allowEarlyGate = skydiveFused ? request.settleMs === undefined : canEarlyExitSettle
        if (remaining <= 0 || (allowEarlyGate && earlySettleReleased)) {
          sharedSettlePromise = Promise.resolve()
        } else if (allowEarlyGate) {
          const earlyGate = new Promise<void>((resolve) => { releaseEarlySettle = resolve })
          sharedSettlePromise = Promise.race([
            waitWithAbortSignal(Math.ceil(remaining), signal),
            earlyGate,
          ])
        } else {
          sharedSettlePromise = waitWithAbortSignal(Math.ceil(remaining), signal)
        }
        void sharedSettlePromise.catch((error: unknown) => {
          if (signal.aborted || isAbortOrTimeoutError(error)) return
          this.deps.ctx.logger.warn('skydive-input-verify: settle wait failed (%s)', sanitizeSecurityError(error))
        })
      }
      return sharedSettlePromise
    }

    const probeDeadlineMs = Math.max(DIRTY_RECT_HASH_TIMEOUT_MS, effectiveSettleMs + DIRTY_RECT_HASH_TIMEOUT_MS)
    const runDiff = async (): Promise<{ readonly diff?: PostActionDiff; readonly timedOut: boolean }> => {
      if (baseline === undefined || !hasBaselineProbes) {
        if (!skydiveFused) triggerEarlySettle()
        return { timedOut: false }
      }
      let boundedSignal: AbortSignal | undefined
      const probeBounded = async (): Promise<PostActionDiff | undefined> => {
        const budget = Math.floor(probeDeadlineMs - Math.max(0, this.now() - deliveredAt))
        if (budget <= 0 || isAborted()) return undefined
        boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(budget)])
        return resolvePostActionDiff(backend, targetLabel, baseline, boundedSignal, probeOptions)
      }
      try {
        const first = await resolvePostActionDiff(backend, targetLabel, baseline, signal, probeOptions)
        if (first.changed || isAborted()) {
          if (first.changed && skydiveFused) {
            triggerEarlySettle()
          } else if (first.changed && canEarlyExitSettle) {
            const minPaintRemain = DEFAULT_FUSED_SETTLE_MS - (this.now() - deliveredAt)
            if (minPaintRemain > 0) await waitWithAbortSignal(Math.ceil(minPaintRemain), signal)
          }
          return { diff: first, timedOut: false }
        }
        if (baseline.roi !== undefined || baseline.luma !== undefined || canEarlyExitSettle) {
          const checkpoints = canEarlyExitSettle
            ? [DEFAULT_FUSED_SETTLE_MS, Math.min(75, effectiveSettleMs), effectiveSettleMs]
            : [request.settleMs ?? DEFAULT_FUSED_SETTLE_MS]
          let latestDiff: PostActionDiff = first
          let prevCheckpoint = -1
          for (const targetElapsedMs of checkpoints) {
            if (targetElapsedMs <= prevCheckpoint || isAborted()) continue
            prevCheckpoint = targetElapsedMs
            if (!canEarlyExitSettle && targetElapsedMs === effectiveSettleMs) {
              await getSharedSettle()
            } else {
              const remaining = targetElapsedMs - (this.now() - deliveredAt)
              if (remaining > 0) await waitWithAbortSignal(Math.ceil(remaining), signal)
            }
            const next = await probeBounded()
            if (next === undefined) break
            latestDiff = next
            if (next.changed) {
              return { diff: next, timedOut: false }
            }
          }
          return { diff: latestDiff, timedOut: false }
        }
        return { diff: first, timedOut: false }
      } catch (error: unknown) {
        if (isAborted()) return { timedOut: false }
        if (boundedSignal?.aborted || isAbortOrTimeoutError(error)) return { timedOut: true }
        this.deps.ctx.logger.debug('skydive-input-verify: diff probe failed (%s)', sanitizeSecurityError(error))
        return { timedOut: false }
      } finally {
        if (!skydiveFused) triggerEarlySettle()
      }
    }

    const runFused = async (): Promise<Awaited<ReturnType<typeof captureFusedPostActionScreenshot>> | undefined> => {
      if (isAborted() || request.fusedScreenshotMode === undefined || captureStore === undefined) return undefined
      const guardStore = this.deps.getGuardStore()
      const ocrProvider = this.deps.getOcrProvider?.()
      try {
        return await captureFusedPostActionScreenshot({
          ctx: this.deps.ctx,
          startedAt: deliveredAt,
          sessionId,
          backend,
          captureStore,
          ...(guardStore === undefined ? {} : { guardStore }),
          ...(this.deps.states === undefined ? {} : { states: this.deps.states }),
          ...(skydiveFused ? { skydive: true } : {}),
          ...(ocrProvider === undefined ? {} : { ocrProvider }),
          ...(this.deps.onSecurityScanned === undefined ? {} : { onSecurityScanned: this.deps.onSecurityScanned }),
          targetLabel,
          actionKind,
          mode: request.fusedScreenshotMode,
          ...(request.matchPriorDimension === true && priorRawDimensions !== undefined
            ? { maxDimension: Math.max(SKYDIVE_CAPTURE_MAX_DIMENSION, priorRawDimensions.width, priorRawDimensions.height) }
            : {}),
          ...(skydiveFused
            ? { settleMs: skydiveFusedSettleMs }
            : (request.settleMs === undefined ? {} : { settleMs: request.settleMs })),
          settleWait: getSharedSettle(),
          signal,
        })
      } catch (error: unknown) {
        if (!isAborted()) {
          this.deps.ctx.logger.debug('skydive-input-verify: fused screenshot failed (%s)', sanitizeSecurityError(error))
        }
        return undefined
      }
    }

    const [diffOutcome, fused] = await Promise.all([runDiff(), runFused()])
    const { diff, timedOut } = diffOutcome

    const verificationDoneAt = this.now()
    request.onTimings?.({ verification_done_at: verificationDoneAt })

    const fusedFields = fused === undefined
      ? {}
      : pickDefined({
        screenshotRef: fused.screenshotRef,
        captureGeometry: fused.captureGeometry,
        fusedCaptureMs: fused.fusedCaptureMs,
        fusedScreenshotMode: fused.fusedScreenshotMode,
        fusedScreenshotOmittedReason: fused.omittedReason,
        elementsText: fused.elementsText,
      })

    if (isAborted()) {
      return { status: 'unknown', requestId, reason: 'aborted', verificationStartAt, verificationDoneAt, ...fusedFields }
    }

    const expectedTargetKey = normalizeObservationTarget(targetLabel).key
    const targetMatches = priorTargetKey !== undefined && priorTargetKey === expectedTargetKey
    const dimensionsMatch = priorRawDimensions !== undefined
      && fused?.rawDimensions !== undefined
      && priorRawDimensions.width === fused.rawDimensions.width
      && priorRawDimensions.height === fused.rawDimensions.height
    const sha256Changed = fused?.screenshotRef !== undefined
      && priorSha256 !== undefined
      && fused.postSha256 !== undefined
      && targetMatches
      && dimensionsMatch
      ? fused.postSha256 !== priorSha256
      : undefined

    if (diff !== undefined && diff.verificationSource !== 'none') {
      const combineUiaWithSha = diff.verificationSource === 'uia' && sha256Changed !== undefined
      const verificationSource = diff.roiDiff !== undefined
        ? 'roi' as const
        : (combineUiaWithSha ? 'mad-and-uia' as const : diff.verificationSource)
      const fullscreenShaConfirmed = diff.roiDiff === undefined
        && diff.verificationSource === 'mad'
        && !diff.changed
        && sha256Changed === true
        && (diff.visualDiffMad ?? 0) >= 0.002
      const changed = combineUiaWithSha
        ? (diff.changed || sha256Changed)
        : (diff.changed || fullscreenShaConfirmed)
      const outcome: SkydiveVerificationOutcome = {
        status: 'verified',
        requestId,
        changed,
        verificationSource,
        ...pickDefined({
          visualDiffMad: diff.visualDiffMad,
          roiDiff: diff.roiDiff,
          activeWindowAfter: diff.activeWindowAfter,
          focusedElementAfter: diff.focusedElementAfter,
        }),
        verificationStartAt,
        verificationDoneAt,
        ...fusedFields,
      }
      if (changed) {
        captureStore?.bumpPerceptionGeneration(sessionId)
        this.deps.onSceneChanged?.(sessionId, outcome)
      }
      return outcome
    }

    if (sha256Changed !== undefined) {
      const outcome: SkydiveVerificationOutcome = {
        status: 'verified',
        requestId,
        changed: sha256Changed,
        verificationSource: 'mad',
        verificationStartAt,
        verificationDoneAt,
        ...fusedFields,
      }
      if (sha256Changed) {
        captureStore?.bumpPerceptionGeneration(sessionId)
        this.deps.onSceneChanged?.(sessionId, outcome)
      }
      return outcome
    }

    return {
      status: 'unknown',
      requestId,
      reason: timedOut ? 'verification_timeout' : 'verification_unavailable',
      verificationStartAt,
      verificationDoneAt,
      ...fusedFields,
    }
  }

  /**
   * Drop verification records for a disposed session.
   * @param sessionId - Session identifier whose retained verification records should be removed.
   */
  clearSession(sessionId: SessionId): void {
    for (const [reqId, rec] of this.records.entries()) {
      if (rec.sessionId === sessionId) this.records.delete(reqId)
    }
  }

  /** Drop all verification records on plugin teardown. */
  dispose(): void {
    this.records.clear()
  }
}
