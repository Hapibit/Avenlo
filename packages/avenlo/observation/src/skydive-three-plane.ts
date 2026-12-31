/**
 * Cohesive factory and tool-action bridge connecting the three Skydive planes
 * (Control Plane `SkydiveCapabilityService`, Input Data Plane `FastInputDispatcher`,
 * and Verification Plane `SkydiveInputVerificationService`) on one plugin instance.
 * Strictly instance-owned (zero singletons, zero module-level `WeakMap`s).
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-three-plane
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ObservationCaptureStore } from './capture-store.ts'
import { classifyObservationRisk, normalizeObservationTarget, type ObservationConsentManager } from './consent.ts'
import type { InFlightControlRedirector } from './in-flight-redirect.ts'
import { pickDefined } from './internal-utils.ts'
import type { ObservationUiRemote } from './remote.ts'
import { parseScreenScope } from './screen-target.ts'
import {
  SkydiveCapabilityService,
  type ActiveTakeoverLeaseSnapshot,
} from './skydive-capability.ts'
import type { SkydiveControlGear } from './skydive-control-kernel.ts'
import type { FusedScreenshotMode } from './skydive-fast-act.ts'
import {
  FastInputDispatcher,
  resolveFastActionHardBudgetMs,
  type ActionEnvelope,
  type ActionEnvelopeSource,
  type FastInputGuardSink,
  type FastPathUnavailableReason,
} from './skydive-fast-input.ts'
import {
  SkydiveInputVerificationService,
  type SkydiveVerificationOutcome,
} from './skydive-input-verify.ts'
import type { ObservationStateRegistry } from './state.ts'
import { resolveStepForDispatch, type FastControlDispatchSettings } from './tools-fast-control.ts'
import type { RawActionInput } from './tools-schemas.ts'
import { resolvePostActionDiagnosticHint, type ResolvedRawStep } from './tools-verify.ts'
import {
  ObservationError,
  type CoDriveEvent,
  type ObservationAtomicAction,
  type ObservationBackend,
  type ObservationControlReceipt,
  type OcrProvider,
  type PostActionDiff,
} from './types.ts'
import { reportObservationUnexpectedFallback } from './ui-tree-utils.ts'

/** Bundle owning all three Skydive planes for one observation plugin instance. */
export interface SkydiveThreePlaneRuntime {
  readonly capabilities: SkydiveCapabilityService
  readonly verification: SkydiveInputVerificationService
  readonly fastInput: FastInputDispatcher
  attachUiRemote(remote: ObservationUiRemote): void
  invalidateSession(sessionId: SessionId): void
  invalidateAll(): void
  clearSession(sessionId: SessionId): void
  dispose(): void
}

/** Dependencies creating one plugin-scoped {@link SkydiveThreePlaneRuntime}. */
export interface CreateSkydiveThreePlaneDeps {
  readonly ctx: Context
  readonly consent: ObservationConsentManager
  readonly states: ObservationStateRegistry
  readonly redirector: InFlightControlRedirector
  readonly resolveBackend: () => ObservationBackend
  readonly getCaptureStore: () => ObservationCaptureStore | undefined
  readonly getGuardStore: () => FastInputGuardSink | undefined
  readonly getOcrProvider: () => OcrProvider | undefined
  readonly getUiRemote: () => ObservationUiRemote | undefined
  readonly isHeld: (sessionId: SessionId) => boolean
  readonly isUnavailable: (sessionId: SessionId) => boolean
  readonly publishCoDrive: (event: CoDriveEvent) => void
  readonly snapLiveVision: (sessionId: SessionId) => void
  readonly onForegroundSample?: (sessionId: SessionId, action: string, fgBefore: unknown, fgAfter: unknown) => void
  readonly onVerifyTrace?: (event: {
    readonly sessionId: SessionId
    readonly callId?: string
    readonly action: string
    readonly verifyStatus: 'changed' | 'unchanged' | 'unknown'
    readonly captureMs?: number
  }) => void
  readonly onFocusLost?: (sessionId: SessionId, action: string, detail?: string) => void
  readonly skipSecurityUiCoverage?: boolean
  readonly onExecBegin?: (sessionId: SessionId) => (() => void) | void
  readonly onExecEnd?: (sessionId: SessionId) => void
  readonly getSpeedGear?: (sessionId: SessionId) => SkydiveControlGear
  readonly signal: AbortSignal
}

const DISCONNECTED_LEASE: ActiveTakeoverLeaseSnapshot = {
  armed: false,
  required: false,
  listenersConnected: false,
}

/**
 * Instantiate the instance-owned Control, Input Data, and Verification planes for Skydive.
 * @param deps - Plugin-scoped dependencies wiring consent, state, backend, UI remote, and lifecycle hooks.
 * @returns Runtime bundle owning all three Skydive planes for this plugin instance.
 */
export function createSkydiveThreePlaneRuntime(deps: CreateSkydiveThreePlaneDeps): SkydiveThreePlaneRuntime {
  let unsubscribeTakeover: (() => void) | undefined
  const skipSecurityUiCoverage = deps.skipSecurityUiCoverage ?? true

  const capabilities = new SkydiveCapabilityService({
    consent: deps.consent,
    states: deps.states,
    getCaptureStore: deps.getCaptureStore,
    getGuardStore: deps.getGuardStore,
    resolveBackend: deps.resolveBackend,
    getTakeoverLease: sessionId => deps.getUiRemote()?.getActiveTakeoverLease(sessionId) ?? DISCONNECTED_LEASE,
    beginTakeoverLease: (sessionId) => { deps.getUiRemote()?.beginCoDriveSession(sessionId) },
    isHeld: deps.isHeld,
    isUnavailable: deps.isUnavailable,
    snapLiveVision: deps.snapLiveVision,
    skipSecurityUiCoverage,
    ...(deps.onExecBegin === undefined ? {} : { onExecBegin: deps.onExecBegin }),
    ...(deps.onExecEnd === undefined ? {} : { onExecEnd: deps.onExecEnd }),
    ...(deps.getSpeedGear === undefined ? {} : { getSpeedGear: deps.getSpeedGear }),
    signal: deps.signal,
    logger: deps.ctx.logger,
  })

  const verification = new SkydiveInputVerificationService({
    ctx: deps.ctx,
    resolveBackend: deps.resolveBackend,
    getCaptureStore: deps.getCaptureStore,
    getGuardStore: deps.getGuardStore,
    states: deps.states,
    getOcrProvider: deps.getOcrProvider,
    onSceneChanged: (sessionId) => {
      const targetLabel = capabilities.get(sessionId)?.targetLabel
      capabilities.invalidate(sessionId)
      if (skipSecurityUiCoverage) {
        capabilities.prepare(sessionId, targetLabel === undefined ? undefined : { targetLabel })
      } else {
        capabilities.rearmAfterMutation(sessionId, targetLabel)
      }
    },
    onSecurityScanned: (sessionId, targetLabel) => {
      capabilities.prepare(sessionId, { targetLabel })
    },
  })

  const fastInput = new FastInputDispatcher({
    capabilities,
    verification,
    consent: deps.consent,
    getCaptureStore: deps.getCaptureStore,
    getGuardStore: deps.getGuardStore,
    resolveBackend: deps.resolveBackend,
    redirector: deps.redirector,
    isHeld: deps.isHeld,
    isUnavailable: deps.isUnavailable,
    publishCoDrive: deps.publishCoDrive,
    snapLiveVision: deps.snapLiveVision,
    ...(deps.onExecBegin === undefined ? {} : { onExecBegin: deps.onExecBegin }),
    ...(deps.onExecEnd === undefined ? {} : { onExecEnd: deps.onExecEnd }),
    ...(deps.onForegroundSample === undefined ? {} : { onForegroundSample: deps.onForegroundSample }),
    ...(deps.onFocusLost === undefined ? {} : { onFocusLost: deps.onFocusLost }),
    onInputAck: (event) => {
      try {
        deps.ctx.emit('avenlo/skydive-input-ack', {
          sessionId: event.sessionId,
          callId: event.callId ?? event.requestId,
          requestId: event.requestId,
          source: event.source,
          at: event.at,
          timings: event.timings,
        })
      } catch (error: unknown) {
        reportObservationUnexpectedFallback('Skydive fast-path ack emit', error, 'policy')
      }
    },
  })

  return {
    capabilities,
    verification,
    fastInput,
    attachUiRemote(remote: ObservationUiRemote): void {
      unsubscribeTakeover?.()
      unsubscribeTakeover = remote.subscribeTakeoverChanges((sessionId) => {
        if (remote.getActiveTakeoverLease(sessionId).armed) {
          capabilities.prepare(sessionId)
          return
        }
        capabilities.invalidate(sessionId)
      })
    },
    invalidateSession(sessionId: SessionId): void {
      capabilities.invalidate(sessionId)
    },
    invalidateAll(): void {
      capabilities.invalidateAll()
      fastInput.dispose()
    },
    clearSession(sessionId: SessionId): void {
      capabilities.invalidate(sessionId)
      verification.clearSession(sessionId)
    },
    dispose(): void {
      unsubscribeTakeover?.()
      unsubscribeTakeover = undefined
      fastInput.dispose()
      verification.dispose()
      capabilities.dispose()
    },
  }
}

/** Result of attempting to dispatch a single Skydive tool action on the zero-wait fast data plane. */
export type SkydiveFastToolAttempt =
  | {
    readonly kind: 'handled'
    readonly receipt: ObservationControlReceipt
    readonly screenshotRef?: ImageAttachmentRef
  }
  | {
    readonly kind: 'fallback'
    readonly reason: FastPathUnavailableReason
  }

function toPostActionDiff(outcome: SkydiveVerificationOutcome | undefined): PostActionDiff {
  if (outcome === undefined || outcome.status === 'unknown') {
    return { changed: false, verificationSource: 'none' }
  }
  const source = outcome.verificationSource === 'roi' ? 'mad' : outcome.verificationSource
  return {
    changed: outcome.changed,
    verificationSource: source,
    ...pickDefined({
      visualDiffMad: outcome.visualDiffMad,
      roiDiff: outcome.roiDiff,
      activeWindowAfter: outcome.activeWindowAfter,
      focusedElementAfter: outcome.focusedElementAfter,
    }),
  }
}

/**
 * Attempt zero-wait Skydive fast-path execution for one single physical R0/R1 tool call.
 * Performs ONLY pure in-memory checks before invoking `FastInputDispatcher.dispatchFast`;
 * falls back cleanly with zero retry when capability/lease/target/risk/deadline is not ready.
 * @param input - Fast-path dispatch context, action metadata, and optional verification hooks.
 * @returns Handled control receipt (with optional screenshot) or a fallback reason.
 */
export async function tryExecuteSkydiveFastToolAction(input: {
  readonly sessionId: SessionId
  readonly fastInput: FastInputDispatcher
  readonly capabilities: SkydiveCapabilityService
  readonly captureStore: ObservationCaptureStore
  readonly guardStore: {
    buildControlRiskContext: (args: {
      readonly captureStore: ObservationCaptureStore
      readonly states: ObservationStateRegistry
      readonly sessionId: SessionId
      readonly raw: RawActionInput
      readonly stepMeta: readonly ResolvedRawStep[]
      readonly fallbackTargetLabel: string
    }) => { readonly riskInput?: Omit<Parameters<typeof classifyObservationRisk>[0], 'tier' | 'rawTarget'> }
  }
  readonly states: ObservationStateRegistry
  readonly raw: RawActionInput
  readonly preliminary: ObservationAtomicAction
  readonly preliminaryTarget: string
  readonly stepMeta: readonly ResolvedRawStep[]
  readonly fastControl: FastControlDispatchSettings
  readonly actionSource?: ActionEnvelopeSource
  readonly callId?: string
  readonly fusedScreenshotMode?: Exclude<FusedScreenshotMode, 'none'>
  readonly awaitVerification?: boolean
  readonly beforeInput?: () => void
  readonly getSpeedGear?: (sessionId: SessionId) => SkydiveControlGear
  readonly onVerifyTrace?: (event: {
    readonly sessionId: SessionId
    readonly callId?: string
    readonly action: string
    readonly verifyStatus: 'changed' | 'unchanged' | 'unknown'
    readonly captureMs?: number
  }) => void
  readonly onRecordVerifyOutcome?: (verifyStatus: 'changed' | 'unchanged' | 'unknown') => number
}): Promise<SkydiveFastToolAttempt> {
  const {
    sessionId, fastInput, capabilities, captureStore, guardStore, states,
    raw, preliminary, preliminaryTarget, stepMeta, fastControl,
  } = input

  const explicitSpeed = raw.mouseSpeed ?? raw.mouse_speed
  if (explicitSpeed === 'natural') {
    return { kind: 'fallback', reason: 'unsupported_fast_action' }
  }
  const cap = capabilities.get(sessionId)
  if (cap === undefined) return { kind: 'fallback', reason: 'capability_missing' }
  const requestedKey = normalizeObservationTarget(preliminaryTarget).key
  const requestedScreen = parseScreenScope(preliminaryTarget)
  if (
    requestedKey !== cap.targetKey
    && (parseScreenScope(cap.targetLabel) === undefined || (requestedScreen !== undefined && requestedScreen.kind !== 'primary'))
  ) {
    return { kind: 'fallback', reason: 'stale_target' }
  }

  const riskContext = guardStore.buildControlRiskContext({
    captureStore,
    states,
    sessionId,
    raw,
    stepMeta,
    fallbackTargetLabel: cap.targetLabel,
  })
  const riskTier = classifyObservationRisk({
    ...riskContext.riskInput,
    tier: 'control',
    rawTarget: preliminary.target ?? cap.targetLabel,
  }).rule.tier
  if (riskTier !== 'R0' && riskTier !== 'R1') {
    return { kind: 'fallback', reason: 'r2_requires_transactional' }
  }

  const singleMeta = stepMeta[0]
  const stepResolved = resolveStepForDispatch(
    captureStore, sessionId, cap.targetLabel, preliminary, singleMeta?.fromZoom === true, singleMeta?.zoomId,
  )
  input.beforeInput?.()

  const requestId = randomUUID()
  const envelope: ActionEnvelope = {
    requestId,
    sessionId,
    leaseId: cap.leaseId,
    targetLabel: cap.targetLabel,
    targetIdentity: cap.target,
    perceptionGeneration: cap.perceptionGeneration,
    securityGeneration: cap.securityGeneration,
    action: stepResolved.dispatched,
    riskTier,
    deadlineAt: performance.now() + resolveFastActionHardBudgetMs(stepResolved.dispatched.kind),
    source: input.actionSource ?? 'model-tool',
    requiresVerification: input.awaitVerification !== false || input.fusedScreenshotMode !== undefined,
    mouseSpeed: 'instant',
    cornerFailSafe: fastControl.cornerFailSafe,
  }

  const speedGear = input.getSpeedGear?.(sessionId)
  const settleMs = speedGear === 'turbo' ? 10 : (speedGear === 'fast' ? 15 : undefined)
  const fastRes = await fastInput.dispatchFast(envelope, cap, {
    ...pickDefined({
      callId: input.callId,
      fusedScreenshotMode: input.fusedScreenshotMode,
      settleMs,
    }),
  })
  if (fastRes.status === 'fast_path_unavailable') {
    return { kind: 'fallback', reason: fastRes.reason }
  }
  if (fastRes.status === 'failed') {
    throw new ObservationError('CONTROL_DENIED', `observation: 快速输入未确认（${fastRes.reason}），未自动重试。`)
  }

  if (input.awaitVerification === false) {
    capabilities.prepare(sessionId, { targetLabel: cap.targetLabel })
    const receipt: ObservationControlReceipt = {
      performed: fastRes.performed,
      requestId: fastRes.requestId,
      verified: false,
      coordinateSpace: stepResolved.coordinateSpace,
      deliveryMode: 'foreground',
      riskTier,
      mouseSpeed: fastControl.mouseSpeed,
      cornerFailSafe: fastControl.cornerFailSafe,
      ...(fastRes.fastMouse === true ? { fastMouse: true } : {}),
      ...(fastRes.fastKeyboard === true ? { fastKeyboard: true } : {}),
      timings: { ...fastRes.timings },
      ...pickDefined({
        resolvedElementId: singleMeta?.resolvedElementId,
        inputCoords: stepResolved.inputCoords,
        screenCoords: stepResolved.screenCoords,
        toInputCoords: stepResolved.toInputCoords,
        toScreenCoords: stepResolved.toScreenCoords,
      }),
    }
    return { kind: 'handled', receipt }
  }

  const outcome = fastRes.verificationPromise === undefined ? undefined : await fastRes.verificationPromise
  capabilities.prepare(sessionId, { targetLabel: cap.targetLabel })
  const postActionDiff = toPostActionDiff(outcome)
  const verifyStatus: 'changed' | 'unchanged' | 'unknown' = outcome === undefined || outcome.status === 'unknown'
    ? 'unknown'
    : (postActionDiff.changed ? 'changed' : 'unchanged')
  input.onVerifyTrace?.({
    sessionId,
    ...(input.callId === undefined ? {} : { callId: input.callId }),
    action: preliminary.kind,
    verifyStatus,
    ...(outcome?.fusedCaptureMs === undefined ? {} : { captureMs: outcome.fusedCaptureMs }),
  })
  const consecutiveUnchanged = input.onRecordVerifyOutcome?.(verifyStatus) ?? 0
  const diagnosticHint = resolvePostActionDiagnosticHint({
    actionKind: preliminary.kind,
    skydive: true,
    targetLabel: cap.targetLabel,
    coordinateSpace: stepResolved.coordinateSpace,
    hasCoordinates: stepResolved.inputCoords !== undefined,
    usedElementId: singleMeta?.resolvedElementId !== undefined,
    postActionDiff,
    hasFusedScreenshot: outcome?.screenshotRef !== undefined,
    consecutiveUnchanged,
  })
  const timings: Readonly<Record<string, number | undefined>> = { ...fastRes.timings }
  const receipt: ObservationControlReceipt = {
    performed: fastRes.performed,
    requestId: fastRes.requestId,
    verified: outcome?.status === 'verified',
    coordinateSpace: stepResolved.coordinateSpace,
    deliveryMode: 'foreground',
    riskTier,
    mouseSpeed: fastControl.mouseSpeed,
    cornerFailSafe: fastControl.cornerFailSafe,
    ...(fastRes.fastMouse === true ? { fastMouse: true } : {}),
    ...(fastRes.fastKeyboard === true ? { fastKeyboard: true } : {}),
    timings,
    postActionDiff,
    ...pickDefined({
      resolvedElementId: singleMeta?.resolvedElementId,
      inputCoords: stepResolved.inputCoords,
      screenCoords: stepResolved.screenCoords,
      toInputCoords: stepResolved.toInputCoords,
      toScreenCoords: stepResolved.toScreenCoords,
      diagnosticHint,
      captureGeometry: outcome?.captureGeometry,
      fusedCaptureMs: outcome?.fusedCaptureMs,
      fusedScreenshotMode: outcome?.fusedScreenshotMode,
      fusedScreenshotOmittedReason: outcome?.fusedScreenshotOmittedReason,
      elementsText: outcome?.elementsText,
    }),
  }
  return {
    kind: 'handled',
    receipt,
    ...(outcome?.screenshotRef === undefined ? {} : { screenshotRef: outcome.screenshotRef }),
  }
}
