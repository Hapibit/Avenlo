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
import type { ObservationCaptureStore } from './capture-store.ts'
import { normalizeObservationTarget } from './consent.ts'
import { pickDefined } from './internal-utils.ts'
import {
  captureFusedPostActionScreenshot,
  DEFAULT_FUSED_SETTLE_MS,
  type FusedScreenshotMode,
} from './skydive-fast-act.ts'
import type { SkydiveSecurityGuardSink } from './skydive-security.ts'
import type { ObservationStateRegistry } from './state.ts'
import {
  DIRTY_RECT_HASH_TIMEOUT_MS,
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

function sanitizeVerificationError(error: unknown): string {
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string' ? `:${error.code}` : ''
    return `${error.name}${code}`
  }
  return typeof error
}

function isAbortOrTimeoutError(error: unknown): boolean {
  if (error instanceof DOMException || error instanceof Error) {
    return error.name === 'AbortError' || error.name === 'TimeoutError'
  }
  return false
}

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

  /** Read the settled verification outcome for `requestId`, or `undefined` if still pending/absent. */
  getResult(requestId: string): SkydiveVerificationOutcome | undefined {
    return this.records.get(requestId)?.outcome
  }

  /** Await the asynchronous verification outcome for `requestId` (if tracked). */
  waitFor(requestId: string): Promise<SkydiveVerificationOutcome | undefined> {
    const rec = this.records.get(requestId)
    return rec ? rec.promise : Promise.resolve(undefined)
  }

  /**
   * Schedule asynchronous verification immediately after `input_ack` without delaying the caller.
   * Returns a handle carrying the exact same `requestId` and settlement promise.
   */
  schedule(request: ScheduleInputVerificationRequest): {
    readonly requestId: string
    readonly promise: Promise<SkydiveVerificationOutcome>
  } {
    const lastShot = this.deps.getCaptureStore()?.getLastScreenshot(request.sessionId)
    const priorTargetKey = lastShot?.targetKey
    const priorSha256 = lastShot !== undefined && lastShot.png.byteLength > 0
      ? createHash('sha256').update(lastShot.png).digest('hex')
      : undefined
    const promise = this.runVerification(request, priorTargetKey, priorSha256)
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
    priorSha256: string | undefined,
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

    const backend = this.deps.resolveBackend()
    const probeOptions = {
      ...(request.skipUiaProbe === true ? { skipUiaProbe: true } : {}),
      ...pickDefined({ targetWindowHandle: request.targetWindowHandle }),
    }

    const captureStore = this.deps.getCaptureStore()
    const runDiff = async (): Promise<{ readonly diff?: PostActionDiff; readonly timedOut: boolean }> => {
      if (baseline === undefined || (baseline.roi === undefined && baseline.luma === undefined
        && baseline.activeWindow === undefined && baseline.focusedElement === undefined)) {
        return { timedOut: false }
      }
      let secondSignal: AbortSignal | undefined
      try {
        const first = await resolvePostActionDiff(backend, targetLabel, baseline, signal, probeOptions)
        if (!first.changed && !isAborted() && (baseline.roi !== undefined || baseline.luma !== undefined)) {
          const settleMs = request.settleMs ?? DEFAULT_FUSED_SETTLE_MS
          const remaining = settleMs - (this.now() - deliveredAt)
          if (remaining > 0) await waitWithAbortSignal(Math.ceil(remaining), signal)
          if (!isAborted()) {
            const budget = Math.floor(DIRTY_RECT_HASH_TIMEOUT_MS - Math.max(0, this.now() - deliveredAt))
            if (budget > 0) {
              secondSignal = AbortSignal.any([signal, AbortSignal.timeout(budget)])
              return { diff: await resolvePostActionDiff(backend, targetLabel, baseline, secondSignal, probeOptions), timedOut: false }
            }
          }
        }
        return { diff: first, timedOut: false }
      } catch (error: unknown) {
        if (isAborted()) return { timedOut: false }
        if (secondSignal?.aborted || isAbortOrTimeoutError(error)) return { timedOut: true }
        this.deps.ctx.logger.debug('skydive-input-verify: diff probe failed (%s)', sanitizeVerificationError(error))
        return { timedOut: false }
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
          ...(request.skydive === true ? { skydive: true } : {}),
          ...(ocrProvider === undefined ? {} : { ocrProvider }),
          ...(this.deps.onSecurityScanned === undefined ? {} : { onSecurityScanned: this.deps.onSecurityScanned }),
          targetLabel,
          actionKind,
          mode: request.fusedScreenshotMode,
          ...(request.settleMs === undefined ? {} : { settleMs: request.settleMs }),
          signal,
        })
      } catch (error: unknown) {
        if (!isAborted()) {
          this.deps.ctx.logger.debug('skydive-input-verify: fused screenshot failed (%s)', sanitizeVerificationError(error))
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
      })

    if (isAborted()) {
      return { status: 'unknown', requestId, reason: 'aborted', verificationStartAt, verificationDoneAt, ...fusedFields }
    }

    if (diff !== undefined && diff.verificationSource !== 'none') {
      const verificationSource = diff.roiDiff !== undefined ? 'roi' as const : diff.verificationSource
      const outcome: SkydiveVerificationOutcome = {
        status: 'verified',
        requestId,
        changed: diff.changed,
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
      if (diff.changed) {
        captureStore?.bumpPerceptionGeneration(sessionId)
        this.deps.onSceneChanged?.(sessionId, outcome)
      }
      return outcome
    }

    const expectedTargetKey = normalizeObservationTarget(targetLabel).key
    const targetMatches = priorTargetKey === undefined || priorTargetKey === expectedTargetKey
    if (
      fused?.screenshotRef !== undefined
      && priorSha256 !== undefined
      && fused.postSha256 !== undefined
      && targetMatches
    ) {
      const changed = fused.postSha256 !== priorSha256
      const outcome: SkydiveVerificationOutcome = {
        status: 'verified',
        requestId,
        changed,
        verificationSource: 'mad',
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

    return {
      status: 'unknown',
      requestId,
      reason: timedOut ? 'verification_timeout' : 'verification_unavailable',
      verificationStartAt,
      verificationDoneAt,
      ...fusedFields,
    }
  }

  /** Drop verification records for a disposed session. */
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
