/**
 * Input Data Plane: sole unified {@link FastInputDispatcher} routing every Skydive action source
 * (`voice-reflex`, `omni`, `model-tool`, `stream`, continuous play) through a uniform {@link ActionEnvelope}.
 *
 * - `dispatchFast`: pure in-memory capability/target/risk/deadline gate -> synchronous Win32 target
 *   verification -> warm native input -> immediate `input_ack` -> async verification plane.
 *   Zero waits on `waitCoDriveReady`, Remote/WS/IPC, OCR, UIA, screenshots, ROI baseline, or LLM.
 *   Hard deadline <= 100 ms; fails fast with `{ status: 'fast_path_unavailable', reason }` and zero retry.
 * - `dispatchTransactional`: delegates first-time localization, stale/missing capability, multi-window,
 *   R2 confirmation, and ordinary non-Skydive chat to the full transactional path.
 *
 * Strictly instance-owned (zero singletons, zero module-level `WeakMap`s).
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-fast-input
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ExtendedObservationBackend } from './backend.ts'
import type { ObservationCaptureStore } from './capture-store.ts'
import type { ObservationConsentManager } from './consent.ts'
import type { InFlightControlRedirector } from './in-flight-redirect.ts'
import { pickDefined } from './internal-utils.ts'
import { parseScreenScope } from './screen-target.ts'
import type {
  CapabilityInvalidReason,
  PreparedControlCapability,
  PreparedTargetIdentity,
  SkydiveCapabilityService,
} from './skydive-capability.ts'
import type { FusedScreenshotMode } from './skydive-fast-act.ts'
import type {
  SkydiveInputVerificationService,
  SkydiveVerificationOutcome,
} from './skydive-input-verify.ts'
import {
  isCommandSurfaceTarget,
  isFocusedPasswordProbe,
  isFocusPasswordProtectedAction,
  resolveSecurityWindowIdentity,
  type SkydiveSecurityGuardSink,
} from './skydive-security.ts'
import type { ActionVerificationBaseline } from './tools-verify-roi.ts'
import type {
  CoDriveEvent,
  ExtendedActionDispatchOptions,
  MouseSpeedProfile,
  ObservationAtomicAction,
  ObservationBackend,
  ObservationRiskTier,
  StableWindowHandle,
} from './types.ts'
import { reportObservationUnexpectedFallback } from './ui-tree-utils.ts'

/** Hard upper bound in milliseconds for fast-path input delivery from `fast_dispatch_received_at`. */
export const FAST_PATH_HARD_DEADLINE_MS = 100

/** Action producer categories routed through {@link FastInputDispatcher}. */
export type ActionEnvelopeSource = 'voice-reflex' | 'omni' | 'model-tool' | 'stream'

/** Uniform action envelope shared by all Skydive input sources. */
export interface ActionEnvelope {
  readonly requestId: string
  readonly sessionId: SessionId
  readonly leaseId: string
  readonly targetLabel: string
  readonly targetIdentity: PreparedTargetIdentity
  readonly perceptionGeneration: number
  readonly securityGeneration?: number
  readonly action: ObservationAtomicAction
  readonly riskTier: ObservationRiskTier
  readonly deadlineAt: number
  readonly source: ActionEnvelopeSource
  readonly requiresVerification: boolean
  readonly mouseSpeed?: MouseSpeedProfile
  readonly cornerFailSafe?: boolean
}

/** High-resolution monotonic timestamps recorded across one fast-path action lifecycle. */
export interface SkydiveDispatchTimings {
  readonly fast_dispatch_received_at: number
  readonly capability_check_start_at: number
  readonly capability_check_end_at: number
  readonly native_dispatch_start_at?: number
  readonly native_input_ack_at?: number
  verification_start_at?: number
  verification_done_at?: number
}

/** Deterministic fast-path rejection reason signaling callers to fall back to the slow transactional path. */
export type FastPathUnavailableReason =
  | CapabilityInvalidReason
  | 'r2_requires_transactional'
  | 'read_only'
  | 'control_busy'
  | 'deadline_exceeded'
  | 'unsupported_platform'
  | 'driver_unavailable'
  | 'password_blocked'
  | 'blocked_command_surface'

/** Discriminated result produced by {@link FastInputDispatcher.dispatchFast}. */
export type FastDispatchResult =
  | {
    readonly status: 'input_ack'
    readonly requestId: string
    readonly leaseId: string
    readonly performed: string
    readonly deliveredAt: number
    readonly verified: false
    readonly fastMouse?: boolean
    readonly fastKeyboard?: boolean
    readonly observedCursorX?: number
    readonly observedCursorY?: number
    readonly timings: SkydiveDispatchTimings
    readonly verificationPromise?: Promise<SkydiveVerificationOutcome>
  }
  | {
    readonly status: 'fast_path_unavailable'
    readonly requestId: string
    readonly leaseId: string
    readonly reason: FastPathUnavailableReason
    readonly timings: SkydiveDispatchTimings
  }
  | {
    readonly status: 'failed'
    readonly requestId: string
    readonly leaseId: string
    readonly reason: string
    readonly timings: SkydiveDispatchTimings
  }

/** Optional per-call verification & policy flags accepted by {@link FastInputDispatcher.dispatchFast}. */
export interface FastDispatchOptions {
  readonly isReadOnly?: boolean
  readonly isDryRun?: boolean
  readonly requireSecurityCoverage?: boolean
  readonly baseline?: ActionVerificationBaseline
  readonly fusedScreenshotMode?: Exclude<FusedScreenshotMode, 'none'>
  readonly matchPriorDimension?: boolean
  readonly skipUiaProbe?: boolean
  readonly settleMs?: number
  readonly callId?: string
}

/** Event emitted immediately upon native OS input acknowledgement, strictly before verification. */
export interface FastInputAckEvent {
  readonly requestId: string
  readonly sessionId: SessionId
  readonly leaseId: string
  readonly source: ActionEnvelopeSource
  readonly performed: string
  readonly at: number
  readonly callId?: string
  readonly timings: SkydiveDispatchTimings
}

/** Guard sink surface supporting zero-I/O in-memory point/password/R2 safety checks on the fast path. */
export interface FastInputGuardSink extends SkydiveSecurityGuardSink {
  checkFastActionGuards?(
    captureStore: ObservationCaptureStore,
    sessionId: SessionId,
    targetLabel: string,
    action: ObservationAtomicAction,
  ): 'ok' | 'password_blocked' | 'r2_requires_transactional'
}

/** Dependencies wiring one observation-plugin-scoped {@link FastInputDispatcher}. */
export interface FastInputDispatcherDeps {
  readonly capabilities: SkydiveCapabilityService
  readonly verification: SkydiveInputVerificationService
  readonly consent: Pick<ObservationConsentManager, 'getControlSignal' | 'hasSessionGrant'>
  readonly getCaptureStore: () => ObservationCaptureStore | undefined
  readonly getGuardStore: () => FastInputGuardSink | undefined
  readonly resolveBackend: () => ObservationBackend
  readonly redirector: Pick<InFlightControlRedirector, 'begin' | 'isInFlight'> & {
    readonly hasUnsettled?: (sessionId: string) => boolean
    readonly hasUnsettledInput?: (sessionId: string) => boolean
  }
  readonly isHeld: (sessionId: SessionId) => boolean
  readonly isUnavailable: (sessionId: SessionId) => boolean
  readonly publishCoDrive?: (event: CoDriveEvent) => void
  readonly snapLiveVision?: (sessionId: SessionId) => void
  readonly onInputAck?: (event: FastInputAckEvent) => void
  readonly platform?: NodeJS.Platform
  readonly now?: () => number
  readonly wallClockNow?: () => number
}

const isAborted = (signal: AbortSignal): boolean => signal.aborted
const FAST_CODRIVE_IDLE_PAUSE_MS = 180

function isCommandSurfaceIdentity(targetLabel: string, target: PreparedTargetIdentity): boolean {
  return isCommandSurfaceTarget(targetLabel)
    || isCommandSurfaceTarget(target.processName)
    || isCommandSurfaceTarget(target.exePath)
}

function pointerActionPoint(action: ObservationAtomicAction): { readonly x: number; readonly y: number } | undefined {
  if ('x' in action && typeof action.x === 'number' && typeof action.y === 'number') {
    return { x: action.x, y: action.y }
  }
  return undefined
}

/**
 * Sole unified Skydive Input Data Plane coordinating `dispatchFast` (hard deadline <= 100 ms,
 * zero async pre-waits, immediate `input_ack`) and `dispatchTransactional` (full slow path).
 */
export class FastInputDispatcher {
  private readonly activeRequests = new Map<SessionId, { readonly requestId: string; readonly leaseId: string }>()
  private readonly idlePauseTimers = new Map<SessionId, ReturnType<typeof setTimeout>>()

  constructor(private readonly deps: FastInputDispatcherDeps) {}

  private clearIdlePauseTimer(sessionId: SessionId): void {
    const existing = this.idlePauseTimers.get(sessionId)
    if (existing !== undefined) {
      clearTimeout(existing)
      this.idlePauseTimers.delete(sessionId)
    }
  }

  private scheduleIdlePause(sessionId: SessionId): void {
    this.clearIdlePauseTimer(sessionId)
    const timer = setTimeout(() => {
      if (this.idlePauseTimers.get(sessionId) !== timer) return
      this.idlePauseTimers.delete(sessionId)
      if (this.activeRequests.has(sessionId) || this.deps.isHeld(sessionId)) return
      try {
        this.deps.publishCoDrive?.({ active: false, sessionId, phase: 'paused' })
      } catch (error: unknown) {
        reportObservationUnexpectedFallback('Skydive fast-path spotlight pause publish', error, 'policy')
      }
    }, FAST_CODRIVE_IDLE_PAUSE_MS)
    timer.unref()
    this.idlePauseTimers.set(sessionId, timer)
  }

  private now(): number {
    return this.deps.now === undefined ? performance.now() : this.deps.now()
  }

  private wallNow(): number {
    return this.deps.wallClockNow === undefined ? Date.now() : this.deps.wallClockNow()
  }

  /** Return the currently executing `{ requestId, leaseId }` for `sessionId` (if any). */
  currentInFlightRequest(sessionId: SessionId): { readonly requestId: string; readonly leaseId: string } | undefined {
    return this.activeRequests.get(sessionId)
  }

  /**
   * Execute a pre-localized R0/R1 action on the zero-wait fast input data plane.
   * Performs ONLY pure in-memory checks before invoking the warm native driver; never waits on
   * `waitCoDriveReady`, Remote/IPC, OCR, UIA, screenshots, ROI baseline, or model calls.
   */
  async dispatchFast(
    envelope: ActionEnvelope,
    capability?: PreparedControlCapability,
    options: FastDispatchOptions = {},
  ): Promise<FastDispatchResult> {
    const receivedAt = this.now()
    const checkStartAt = receivedAt
    const failUnavailable = (reason: FastPathUnavailableReason): FastDispatchResult => ({
      status: 'fast_path_unavailable',
      requestId: envelope.requestId,
      leaseId: envelope.leaseId,
      reason,
      timings: {
        fast_dispatch_received_at: receivedAt,
        capability_check_start_at: checkStartAt,
        capability_check_end_at: this.now(),
      },
    })

    if (envelope.riskTier === 'R2') return failUnavailable('r2_requires_transactional')
    if (options.isReadOnly === true || options.isDryRun === true) return failUnavailable('read_only')
    if ((this.deps.platform ?? process.platform) !== 'win32') return failUnavailable('unsupported_platform')
    if (this.deps.isHeld(envelope.sessionId) || this.deps.isUnavailable(envelope.sessionId)) {
      return failUnavailable('control_stopped')
    }
    if ((this.deps.redirector.hasUnsettledInput?.(envelope.sessionId)
      ?? this.deps.redirector.hasUnsettled?.(envelope.sessionId)
      ?? this.deps.redirector.isInFlight(envelope.sessionId))
      || this.activeRequests.has(envelope.sessionId)) {
      return failUnavailable('control_busy')
    }
    if (!Number.isFinite(envelope.deadlineAt) || envelope.deadlineAt <= receivedAt) {
      return failUnavailable('deadline_exceeded')
    }

    const validated = this.deps.capabilities.validateSync({
      sessionId: envelope.sessionId,
      ...(capability === undefined ? {} : { capability }),
      leaseId: envelope.leaseId,
      actionKind: envelope.action.kind,
      targetIdentity: envelope.targetIdentity,
      perceptionGeneration: envelope.perceptionGeneration,
      ...(envelope.securityGeneration === undefined ? {} : { securityGeneration: envelope.securityGeneration }),
      ...(options.requireSecurityCoverage === undefined ? {} : { requireSecurityCoverage: options.requireSecurityCoverage }),
    })
    if (!validated.ok) return failUnavailable(validated.reason)
    const cap = validated.capability

    if (isCommandSurfaceIdentity(cap.targetLabel, cap.target)
      || isCommandSurfaceIdentity(envelope.targetLabel, envelope.targetIdentity)) {
      return failUnavailable('blocked_command_surface')
    }

    const captureStore = this.deps.getCaptureStore()
    if (captureStore !== undefined) {
      const windows = captureStore.getLastWindows(envelope.sessionId)
      const isScreen = parseScreenScope(cap.targetLabel) !== undefined
      const liveFg = isScreen
        ? (windows.find(w => w.isForeground === true) ?? windows[0])
        : windows.find(w => w.isForeground === true)
      if (liveFg !== undefined && (
        isCommandSurfaceTarget(liveFg.title)
        || isCommandSurfaceTarget(liveFg.processName)
        || isCommandSurfaceTarget(liveFg.exePath)
      )) {
        return failUnavailable('blocked_command_surface')
      }
    }
    const guardStore = this.deps.getGuardStore()
    if (captureStore !== undefined && guardStore?.checkFastActionGuards !== undefined) {
      const guardVerdict = guardStore.checkFastActionGuards(captureStore, envelope.sessionId, cap.targetLabel, envelope.action)
      if (guardVerdict !== 'ok') return failUnavailable(guardVerdict)
    }

    const backend: ObservationBackend & Partial<ExtendedObservationBackend> = this.deps.resolveBackend()
    const execute = backend.performExtendedAction
    if (!execute || !('verifiedPointer' in execute) || execute.verifiedPointer !== true) {
      return failUnavailable('driver_unavailable')
    }

    const controlSignal = this.deps.consent.getControlSignal(envelope.sessionId)
    if (isAborted(controlSignal)) return failUnavailable('lease_revoked')

    this.clearIdlePauseTimer(envelope.sessionId)
    const inFlight = this.deps.redirector.begin(envelope.sessionId)
    this.activeRequests.set(envelope.sessionId, { requestId: envelope.requestId, leaseId: cap.leaseId })

    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    let publishedActiveCoDrive = false
    let emittedConfirmedPointer = false
    try {
      if (isFocusPasswordProtectedAction(envelope.action.kind) && backend.probeFocusedElement !== undefined) {
        const probeBudgetMs = Math.min(25, Math.floor(envelope.deadlineAt - this.now()))
        if (probeBudgetMs <= 0) return failUnavailable('deadline_exceeded')
        const probeCtrl = new AbortController()
        const probeTimer = setTimeout(() => { probeCtrl.abort(new Error('fast focus probe timed out')) }, probeBudgetMs)
        probeTimer.unref()
        try {
          const focusedProbe = await backend.probeFocusedElement(
            { target: cap.targetLabel },
            AbortSignal.any([controlSignal, inFlight.signal, probeCtrl.signal]),
          )
          if (
            isFocusedPasswordProbe(focusedProbe)
            || (captureStore !== undefined && guardStore?.hasFocusedPasswordGuard?.(captureStore, envelope.sessionId) === true)
          ) {
            return failUnavailable('password_blocked')
          }
          if (focusedProbe?.passwordCheckUncertain === true) {
            const winId = captureStore === undefined
              ? undefined
              : resolveSecurityWindowIdentity({
                captureStore,
                sessionId: envelope.sessionId,
                targetKey: cap.targetKey,
                targetLabel: cap.targetLabel,
                focusedProbe,
              })
            if (captureStore === undefined
              || guardStore?.hasSecurityUiCoverage?.(captureStore, envelope.sessionId, cap.targetKey, winId) !== true) {
              return failUnavailable('stale_security')
            }
          }
        } catch {
          if (this.deps.isHeld(envelope.sessionId) || this.deps.isUnavailable(envelope.sessionId) || inFlight.signal.aborted) {
            return failUnavailable('control_stopped')
          }
          return failUnavailable(isAborted(controlSignal) ? 'lease_revoked' : 'stale_security')
        } finally {
          clearTimeout(probeTimer)
        }
        if (this.deps.isHeld(envelope.sessionId) || this.deps.isUnavailable(envelope.sessionId) || inFlight.signal.aborted) {
          return failUnavailable('control_stopped')
        }
        if (isAborted(controlSignal)) return failUnavailable('lease_revoked')
        const revalidated = this.deps.capabilities.validateSync({
          sessionId: envelope.sessionId,
          capability: cap,
          leaseId: envelope.leaseId,
          actionKind: envelope.action.kind,
          targetIdentity: envelope.targetIdentity,
          perceptionGeneration: envelope.perceptionGeneration,
          ...(envelope.securityGeneration === undefined ? {} : { securityGeneration: envelope.securityGeneration }),
          ...(options.requireSecurityCoverage === undefined ? {} : { requireSecurityCoverage: options.requireSecurityCoverage }),
        })
        if (!revalidated.ok) return failUnavailable(revalidated.reason)
      }

      const checkEndAt = this.now()
      const remainingBudgetMs = Math.min(FAST_PATH_HARD_DEADLINE_MS, Math.floor(envelope.deadlineAt - checkEndAt))
      if (remainingBudgetMs <= 0) return failUnavailable('deadline_exceeded')

      const deadlineCtrl = new AbortController()
      deadlineTimer = setTimeout(() => {
        deadlineCtrl.abort(new Error(`fast input exceeded hard deadline (${String(FAST_PATH_HARD_DEADLINE_MS)}ms)`))
      }, remainingBudgetMs)
      deadlineTimer.unref()
      const dispatchSignal = AbortSignal.any([controlSignal, inFlight.signal, deadlineCtrl.signal])

      const isScreenScope = parseScreenScope(cap.targetLabel) !== undefined
      const isKeyboardAction = envelope.action.kind === 'type_text'
        || envelope.action.kind === 'press_key'
        || envelope.action.kind === 'hotkey'
      const targetWindowHandle: StableWindowHandle | undefined = (!isScreenScope || isKeyboardAction)
        && cap.target.windowId !== undefined
        && cap.target.pid !== undefined
        && cap.target.pid > 0
        ? {
          windowId: cap.target.windowId,
          pid: cap.target.pid,
          exePath: cap.target.exePath ?? '',
          processName: cap.target.processName ?? '',
          lastTitle: '',
          isForeground: true,
        }
        : undefined

      const dispatchOptions: ExtendedActionDispatchOptions & { readonly skydivePointer: true } = {
        deliveryMode: 'foreground',
        skydivePointer: true,
        fastPreparedTarget: true,
        mouseSpeed: envelope.mouseSpeed ?? 'instant',
        ...(envelope.cornerFailSafe === undefined ? {} : { cornerFailSafe: envelope.cornerFailSafe }),
        ...(targetWindowHandle === undefined ? {} : { targetWindowHandle }),
      }

      const prePoint = pointerActionPoint(envelope.action)
      try {
        this.deps.publishCoDrive?.({
          active: true,
          sessionId: envelope.sessionId,
          phase: 'spotlight',
          mode: 'live',
          ...(prePoint === undefined ? {} : { point: prePoint }),
          ripple: false,
          label: cap.targetLabel,
        })
        publishedActiveCoDrive = this.deps.publishCoDrive !== undefined
      } catch (error: unknown) {
        reportObservationUnexpectedFallback('Skydive fast-path spotlight publish', error, 'policy')
      }

      const nativeStartAt = this.now()
      try {
        const delivered = await execute(envelope.action, dispatchOptions, dispatchSignal)
        const nativeAckAt = this.now()
        const { observedCursorX, observedCursorY, ...receipt } = delivered
        const expected = envelope.action.kind
        if (dispatchSignal.aborted || receipt.escalated === true || receipt.performed !== expected) {
          const reason = deadlineCtrl.signal.aborted
            ? 'deadline_exceeded'
            : (dispatchSignal.aborted ? 'control_stopped' : 'unconfirmed_input')
          return {
            status: 'failed',
            requestId: envelope.requestId,
            leaseId: cap.leaseId,
            reason,
            timings: {
              fast_dispatch_received_at: receivedAt,
              capability_check_start_at: checkStartAt,
              capability_check_end_at: checkEndAt,
              native_dispatch_start_at: nativeStartAt,
            },
          }
        }

        captureStore?.invalidateSessionScreenshotOcr(envelope.sessionId)

        const timings: SkydiveDispatchTimings = {
          fast_dispatch_received_at: receivedAt,
          capability_check_start_at: checkStartAt,
          capability_check_end_at: checkEndAt,
          native_dispatch_start_at: nativeStartAt,
          native_input_ack_at: nativeAckAt,
        }

        try {
          this.deps.onInputAck?.({
            requestId: envelope.requestId,
            sessionId: envelope.sessionId,
            leaseId: cap.leaseId,
            source: envelope.source,
            performed: expected,
            at: this.wallNow(),
            ...(options.callId === undefined ? {} : { callId: options.callId }),
            timings,
          })
        } catch (error: unknown) {
          reportObservationUnexpectedFallback('Skydive fast-path input_ack hook', error, 'policy')
        }

        const cursorX = typeof observedCursorX === 'number' && Number.isSafeInteger(observedCursorX) ? observedCursorX : undefined
        const cursorY = typeof observedCursorY === 'number' && Number.isSafeInteger(observedCursorY) ? observedCursorY : undefined
        if (receipt.fastMouse === true && receipt.deliveryMode === 'foreground'
          && cursorX !== undefined && cursorY !== undefined
          && !this.deps.isHeld(envelope.sessionId)) {
          try {
            this.deps.publishCoDrive?.({
              active: true,
              sessionId: envelope.sessionId,
              phase: 'spotlight',
              mode: 'live',
              point: { x: cursorX, y: cursorY },
              pointerConfirmed: true,
              ripple: envelope.action.kind === 'click'
                || envelope.action.kind === 'double_click'
                || envelope.action.kind === 'triple_click',
            })
            emittedConfirmedPointer = true
          } catch (error: unknown) {
            reportObservationUnexpectedFallback('Skydive fast-path confirmed cursor publish', error, 'policy')
          }
        }

        this.deps.snapLiveVision?.(envelope.sessionId)

        let verificationPromise: Promise<SkydiveVerificationOutcome> | undefined
        if (envelope.requiresVerification || options.fusedScreenshotMode !== undefined) {
          const scheduled = this.deps.verification.schedule({
            requestId: envelope.requestId,
            sessionId: envelope.sessionId,
            targetLabel: cap.targetLabel,
            actionKind: expected,
            deliveredAt: nativeAckAt,
            ...pickDefined({
              baseline: options.baseline,
              targetWindowHandle,
              fusedScreenshotMode: options.fusedScreenshotMode,
              matchPriorDimension: options.matchPriorDimension,
              settleMs: options.settleMs,
            }),
            skipUiaProbe: options.skipUiaProbe ?? true,
            skydive: true,
            signal: controlSignal,
            onTimings: (patch) => {
              if (patch.verification_start_at !== undefined) timings.verification_start_at = patch.verification_start_at
              if (patch.verification_done_at !== undefined) timings.verification_done_at = patch.verification_done_at
            },
          })
          verificationPromise = scheduled.promise
        }

        return {
          status: 'input_ack',
          requestId: envelope.requestId,
          leaseId: cap.leaseId,
          performed: expected,
          deliveredAt: nativeAckAt,
          verified: false,
          ...(receipt.fastMouse === true ? { fastMouse: true } : {}),
          ...(receipt.fastKeyboard === true ? { fastKeyboard: true } : {}),
          ...(cursorX === undefined ? {} : { observedCursorX: cursorX }),
          ...(cursorY === undefined ? {} : { observedCursorY: cursorY }),
          timings,
          ...(verificationPromise === undefined ? {} : { verificationPromise }),
        }
      } catch (error: unknown) {
        const reason = deadlineCtrl.signal.aborted
          ? 'deadline_exceeded'
          : (error instanceof Error ? error.message : 'unconfirmed_input')
        return {
          status: 'failed',
          requestId: envelope.requestId,
          leaseId: cap.leaseId,
          reason,
          timings: {
            fast_dispatch_received_at: receivedAt,
            capability_check_start_at: checkStartAt,
            capability_check_end_at: checkEndAt,
            native_dispatch_start_at: nativeStartAt,
          },
        }
      }
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer)
      const current = this.activeRequests.get(envelope.sessionId)
      if (current?.requestId === envelope.requestId) this.activeRequests.delete(envelope.sessionId)
      if (publishedActiveCoDrive && !this.deps.isHeld(envelope.sessionId)) {
        if (emittedConfirmedPointer) {
          this.scheduleIdlePause(envelope.sessionId)
        } else {
          try {
            this.deps.publishCoDrive?.({ active: false, sessionId: envelope.sessionId, phase: 'paused' })
          } catch (error: unknown) {
            reportObservationUnexpectedFallback('Skydive fast-path spotlight pause publish', error, 'policy')
          }
        }
      }
      inFlight.done()
    }
  }

  /**
   * Slow transactional path preserving full localization, consent confirmation (including R2 previews),
   * security scans, baseline sampling, post-action verification, and ordinary chat behavior.
   */
  async dispatchTransactional<TResult>(
    _action: { readonly sessionId: SessionId; readonly source: ActionEnvelopeSource; readonly reason?: string },
    runTransactional: () => Promise<TResult>,
  ): Promise<TResult> {
    return runTransactional()
  }

  clearSession(sessionId: SessionId): void {
    this.clearIdlePauseTimer(sessionId)
  }

  dispose(): void {
    for (const timer of this.idlePauseTimers.values()) clearTimeout(timer)
    this.idlePauseTimers.clear()
    this.activeRequests.clear()
  }
}
