/**
 * Input Data Plane: sole unified {@link FastInputDispatcher} routing every Skydive action source
 * (`voice-reflex`, `omni`, `model-tool`) through a uniform {@link ActionEnvelope}.
 *
 * - `dispatchFast`: pure in-memory capability/target/risk/deadline gate -> synchronous Win32 target
 *   verification -> warm native input -> immediate `input_ack` -> async verification plane.
 *   Zero waits on `waitCoDriveReady`, Remote/WS/IPC, OCR, UIA, screenshots, ROI baseline, or LLM.
 *   Hard deadline <= 100 ms (180 ms for focus-sensitive/multi-tap actions); fails fast with
 *   `{ status: 'fast_path_unavailable', reason }` and zero retry.
 * - `dispatchTransactional`: delegates first-time localization, stale/missing capability, multi-window,
 *   R2 confirmation, and ordinary non-Skydive chat to the full transactional path.
 *
 * Strictly instance-owned (zero singletons, zero module-level `WeakMap`s).
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-fast-input
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ExtendedObservationBackend } from './backend.ts'
import type { ObservationCaptureStore } from './capture-store.ts'
import { normalizeObservationTarget, type ObservationConsentManager } from './consent.ts'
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
import type { SkydiveSecurityGuardSink } from './skydive-security.ts'
import { isBrowserForegroundProcess, isDangerousBrowserUriInput } from './skydive-structural-guards.ts'
import { isZOrderToctouError } from './skydive-pointer.ts'
import {
  mergePreClickRoiBaseline,
  stripAndExtractPreClickRoi,
  type ActionVerificationBaseline,
} from './tools-verify-roi.ts'
import { isSecureDesktopUacError } from './win32-worker-guard.ts'
import {
  ObservationError,
  type CoDriveEvent,
  type ExtendedActionDispatchOptions,
  type MouseSpeedProfile,
  type ObservationAtomicAction,
  type ObservationBackend,
  type ObservationRiskTier,
  type StableWindowHandle,
} from './types.ts'
import { reportObservationUnexpectedFallback } from './ui-tree-utils.ts'

/** Hard upper bound in milliseconds for fast-path input delivery from `fast_dispatch_received_at`. */
export const FAST_PATH_HARD_DEADLINE_MS = 100
const EXTENDED_DEADLINE_ACTIONS: ReadonlySet<string> = new Set([
  'double_click', 'triple_click', 'press_key', 'hotkey', 'type_text',
])

/**
 * Return the single authoritative fast-path hard deadline (ms) for an atomic action kind.
 * @param actionKind - Atomic observation action kind identifier.
 * @returns Hard deadline budget in milliseconds.
 */
export function resolveFastActionHardBudgetMs(actionKind: string): number {
  return EXTENDED_DEADLINE_ACTIONS.has(actionKind) ? FAST_PATH_HARD_DEADLINE_MS + 80 : FAST_PATH_HARD_DEADLINE_MS
}

/** Action producer categories routed through {@link FastInputDispatcher}. */
export type ActionEnvelopeSource = 'voice-reflex' | 'omni' | 'model-tool'

/** Uniform action envelope shared by all Skydive input sources. */
export interface ActionEnvelope {
  readonly requestId: string
  readonly sessionId: SessionId
  readonly leaseId: string
  readonly targetLabel: string
  readonly targetIdentity: PreparedTargetIdentity
  readonly targetWindowHandle?: StableWindowHandle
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
  | 'point_probe_unavailable'
  | 'z_order_toctou'
  | 'dangerous_uri_blocked'
  | 'cross_pid_drag_blocked'
  | 'secure_desktop_uac'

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
    /** True when rejection occurred strictly before any OS input event was dispatched. */
    readonly preInputFailed?: true
    readonly timings: SkydiveDispatchTimings
  }

/** Optional per-call verification & policy flags accepted by {@link FastInputDispatcher.dispatchFast}. */
export interface FastDispatchOptions {
  readonly isReadOnly?: boolean
  readonly isDryRun?: boolean
  readonly baseline?: ActionVerificationBaseline
  readonly fusedScreenshotMode?: Exclude<FusedScreenshotMode, 'none'>
  readonly matchPriorDimension?: boolean
  readonly skipUiaProbe?: boolean
  readonly settleMs?: number
  readonly callId?: string
  readonly callerSignal?: AbortSignal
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
export type FastInputGuardSink = SkydiveSecurityGuardSink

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
  readonly onExecBegin?: (sessionId: SessionId) => (() => void) | void
  readonly onExecEnd?: (sessionId: SessionId) => void
  readonly onForegroundSample?: (sessionId: SessionId, action: string, fgBefore: unknown, fgAfter: unknown) => void
  readonly onFocusLost?: (sessionId: SessionId, action: string, detail?: string) => void
  readonly platform?: NodeJS.Platform
  readonly now?: () => number
  readonly wallClockNow?: () => number
}

const isAborted = (signal: AbortSignal): boolean => signal.aborted

function pointerActionPoint(action: ObservationAtomicAction): { readonly x: number; readonly y: number } | undefined {
  if ('x' in action && typeof action.x === 'number' && typeof action.y === 'number') {
    return { x: action.x, y: action.y }
  }
  return undefined
}

/**
 * Sole unified Skydive Input Data Plane coordinating `dispatchFast` (hard deadline <= 100 ms,
 * zero async pre-waits, immediate `input_ack`).
 */
export class FastInputDispatcher {
  private readonly activeRequests = new Map<SessionId, { readonly requestId: string; readonly leaseId: string }>()

  constructor(private readonly deps: FastInputDispatcherDeps) {}

  private now(): number {
    return this.deps.now === undefined ? performance.now() : this.deps.now()
  }

  private wallNow(): number {
    return this.deps.wallClockNow === undefined ? Date.now() : this.deps.wallClockNow()
  }

  /**
   * Execute a pre-localized R0/R1 action on the zero-wait fast input data plane.
   * Performs ONLY pure in-memory checks before invoking the warm native driver; never waits on
   * `waitCoDriveReady`, Remote/IPC, OCR, UIA, screenshots, ROI baseline, or model calls.
   * @param envelope - Uniform action envelope describing target, action, lease, and deadline.
   * @param capability - Optional pre-fetched prepared control capability to validate synchronously.
   * @param options - Per-call verification, dry-run, settle, and abort options.
   * @returns Discriminated fast-path acknowledgement, unavailability reason, or failure result.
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

    if (envelope.riskTier !== 'R0' && envelope.riskTier !== 'R1') {
      return failUnavailable('r2_requires_transactional')
    }
    if (options.isReadOnly === true || options.isDryRun === true) return failUnavailable('read_only')
    if ((this.deps.platform ?? process.platform) !== 'win32') return failUnavailable('unsupported_platform')
    if (options.callerSignal?.aborted || this.deps.isHeld(envelope.sessionId) || this.deps.isUnavailable(envelope.sessionId)) {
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
    if (envelope.action.kind === 'type_text' && /[\r\n\t]/u.test(envelope.action.text)) {
      return failUnavailable('unsupported_fast_action')
    }

    const actionPoint = pointerActionPoint(envelope.action)
    const validated = this.deps.capabilities.validateSync({
      sessionId: envelope.sessionId,
      ...(capability === undefined ? {} : { capability }),
      leaseId: envelope.leaseId,
      actionKind: envelope.action.kind,
      ...(actionPoint === undefined ? {} : { actionPoint }),
      targetIdentity: envelope.targetIdentity,
      perceptionGeneration: envelope.perceptionGeneration,
      ...(envelope.securityGeneration === undefined ? {} : { securityGeneration: envelope.securityGeneration }),
    })
    if (!validated.ok) return failUnavailable(validated.reason)
    const cap = validated.capability

    const captureStore = this.deps.getCaptureStore()
    if (
      (envelope.action.kind === 'type_text' || envelope.action.kind === 'set_value')
      && isDangerousBrowserUriInput(envelope.action.text)
    ) {
      const fgWin = captureStore?.getLastWindows(envelope.sessionId).find(w => w.isForeground === true)
      const procName = envelope.targetWindowHandle?.processName
        ?? cap.target.processName
        ?? envelope.targetIdentity.processName
        ?? fgWin?.processName
      const exePath = envelope.targetWindowHandle?.exePath
        ?? cap.target.exePath
        ?? envelope.targetIdentity.exePath
        ?? fgWin?.exePath
      const winTitle = envelope.targetWindowHandle?.lastTitle ?? fgWin?.title ?? envelope.targetLabel
      const hasKnownProcess = Boolean(procName?.trim() || exePath?.trim() || fgWin?.title.trim())
      if (!hasKnownProcess || isBrowserForegroundProcess(procName, exePath, winTitle)) {
        return failUnavailable('dangerous_uri_blocked')
      }
    }
    const backend: ObservationBackend & Partial<ExtendedObservationBackend> = this.deps.resolveBackend()
    const execute = backend.performExtendedAction
    if (!execute || !('verifiedPointer' in execute) || execute.verifiedPointer !== true) {
      return failUnavailable('driver_unavailable')
    }

    const controlSignal = this.deps.consent.getControlSignal(envelope.sessionId)
    if (isAborted(controlSignal)) return failUnavailable('lease_revoked')

    const inFlight = this.deps.redirector.begin(envelope.sessionId)
    this.activeRequests.set(envelope.sessionId, { requestId: envelope.requestId, leaseId: cap.leaseId })

    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    let publishedActiveCoDrive = false
    let emittedConfirmedPointer = false
    try {
      const checkEndAt = this.now()
      const hardBudgetMs = resolveFastActionHardBudgetMs(envelope.action.kind)
      const remainingBudgetMs = Math.min(hardBudgetMs, Math.floor(envelope.deadlineAt - checkEndAt))
      if (remainingBudgetMs <= 0) return failUnavailable('deadline_exceeded')

      const deadlineCtrl = new AbortController()
      deadlineTimer = setTimeout(() => {
        deadlineCtrl.abort(new Error(`fast input exceeded hard deadline (${String(hardBudgetMs)}ms)`))
      }, remainingBudgetMs)
      deadlineTimer.unref()
      const dispatchSignal = AbortSignal.any([
        controlSignal,
        inFlight.signal,
        deadlineCtrl.signal,
        ...(options.callerSignal ? [options.callerSignal] : []),
      ])

      // Screen-scoped clicks stay unbound unless the caller supplied a verified target window handle;
      // skydivePointer always blocks Avenlo overlays and enforces Z-order cross-PID checks when bound.
      const capScreen = parseScreenScope(cap.targetLabel)
      const requestedTarget = envelope.action.target ?? envelope.targetLabel
      const isScreenScoped = parseScreenScope(requestedTarget) !== undefined || capScreen !== undefined
      const multiMonitorConsented = capScreen !== undefined
        && capScreen.kind !== 'primary'
        && normalizeObservationTarget(requestedTarget).key === cap.targetKey
      const explicitHandle = envelope.targetWindowHandle !== undefined
        && envelope.targetWindowHandle.windowId.length > 0
        && Number.isSafeInteger(envelope.targetWindowHandle.pid)
        && envelope.targetWindowHandle.pid > 0
        ? envelope.targetWindowHandle
        : undefined
      const targetWindowHandle: StableWindowHandle | undefined = explicitHandle ?? (
        !isScreenScoped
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
      )
      const isClickAction = envelope.action.kind === 'click'
        || envelope.action.kind === 'double_click'
        || envelope.action.kind === 'triple_click'

      const dispatchOptions: ExtendedActionDispatchOptions & { readonly skydivePointer: true } = {
        deliveryMode: 'foreground',
        skydivePointer: true,
        fastPreparedTarget: true,
        mouseSpeed: envelope.mouseSpeed ?? 'instant',
        ...(isClickAction && (envelope.requiresVerification || options.baseline !== undefined)
          ? { capturePreClickRoi: true }
          : {}),
        ...(envelope.cornerFailSafe === undefined ? {} : { cornerFailSafe: envelope.cornerFailSafe }),
        ...(multiMonitorConsented ? { multiMonitorConsented: true } : {}),
        ...(targetWindowHandle === undefined ? {} : { targetWindowHandle }),
      }

      const prePoint = pointerActionPoint(envelope.action)
      try {
        this.deps.publishCoDrive?.({
          active: true,
          sessionId: envelope.sessionId,
          phase: 'spotlight',
          mode: 'live',
          requireConfirmedPointer: true,
          ...(prePoint === undefined ? {} : { point: prePoint }),
          ripple: false,
          label: cap.targetLabel,
        })
        publishedActiveCoDrive = this.deps.publishCoDrive !== undefined
      } catch (error: unknown) {
        reportObservationUnexpectedFallback('Skydive fast-path spotlight publish', error, 'policy')
      }

      const nativeStartAt = this.now()
      let execStarted = false
      let releaseExec: (() => void) | void = undefined
      try {
        releaseExec = this.deps.onExecBegin?.(envelope.sessionId)
        execStarted = true
        const delivered = await execute(envelope.action, dispatchOptions, dispatchSignal)
        const nativeAckAt = this.now()
        const { cleanReceipt, preClickRoi, preClickRoiPoint } = stripAndExtractPreClickRoi(delivered)
        const { observedCursorX, observedCursorY, fgBefore, fgAfter, ...receipt } = cleanReceipt
        if (fgBefore !== undefined || fgAfter !== undefined) {
          this.deps.onForegroundSample?.(envelope.sessionId, envelope.action.kind, fgBefore, fgAfter)
        }
        const effectiveBaseline = mergePreClickRoiBaseline(options.baseline, preClickRoi, preClickRoiPoint)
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
              requireConfirmedPointer: true,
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
              baseline: effectiveBaseline,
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
        if (!deadlineCtrl.signal.aborted) {
          if (isZOrderToctouError(error)) {
            this.deps.capabilities.invalidate(envelope.sessionId)
            return failUnavailable('z_order_toctou')
          }
          if (isSecureDesktopUacError(error)) {
            return failUnavailable('secure_desktop_uac')
          }
        }
        const reason = deadlineCtrl.signal.aborted
          ? 'deadline_exceeded'
          : (dispatchSignal.aborted ? 'control_stopped' : (error instanceof Error ? error.message : 'unconfirmed_input'))
        if (reason.startsWith('focus_lost')) {
          this.deps.onFocusLost?.(envelope.sessionId, envelope.action.kind, reason)
        }
        const preInputFailed = !deadlineCtrl.signal.aborted && (
          reason.startsWith('focus_lost')
          || (error instanceof ObservationError && (
            error.code === 'ACTION_DRIVER_UNAVAILABLE'
            || error.code === 'INVALID_TARGET'
          ))
        )
        return {
          status: 'failed',
          requestId: envelope.requestId,
          leaseId: cap.leaseId,
          reason,
          ...(preInputFailed ? { preInputFailed: true as const } : {}),
          timings: {
            fast_dispatch_received_at: receivedAt,
            capability_check_start_at: checkStartAt,
            capability_check_end_at: checkEndAt,
            native_dispatch_start_at: nativeStartAt,
          },
        }
      } finally {
        if (typeof releaseExec === 'function') releaseExec()
        else if (execStarted) this.deps.onExecEnd?.(envelope.sessionId)
      }
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer)
      const current = this.activeRequests.get(envelope.sessionId)
      if (current?.requestId === envelope.requestId) this.activeRequests.delete(envelope.sessionId)
      if (publishedActiveCoDrive && !this.deps.isHeld(envelope.sessionId) && !emittedConfirmedPointer) {
        try {
          this.deps.publishCoDrive?.({ active: false, sessionId: envelope.sessionId, phase: 'paused' })
        } catch (error: unknown) {
          reportObservationUnexpectedFallback('Skydive fast-path spotlight pause publish', error, 'policy')
        }
      }
      inFlight.done()
    }
  }

  /** Clear active in-flight request tracking on dispatcher teardown. */
  dispose(): void {
    this.activeRequests.clear()
  }
}
