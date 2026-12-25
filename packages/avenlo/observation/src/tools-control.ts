/**
 * Tier-2 control action resolution, coordinate mapping, batch/atomic dispatch,
 * and bounded local self-healing orchestration for `@deepseek-ai/dsh-avenlo-observation`.
 */
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { waitWithAbortSignal } from './backend.ts'
import { assertLiveRootAgent, classifyObservationRisk, normalizeObservationTarget } from './consent.ts'
import type { ObservationConsentManager } from './consent.ts'
import {
  buildRedirectControlReceipt,
  REDIRECT_DIAGNOSTIC_HINT,
  runWithSoftRedirectGuard,
  type InFlightControlHandle,
  type InFlightControlRedirector,
} from './in-flight-redirect.ts'
import { errorMessage, pickDefined } from './internal-utils.ts'
import { openHttpsUrlInDefaultBrowser } from './open-url-launcher.ts'
import {
  BATCH_STEP_VISUAL_CHANGE_THRESHOLD,
  compareBatchStepVisualProbes,
  DEFAULT_FUSED_SETTLE_MS,
  DEFAULT_SKYDIVE_INTER_KEY_MS,
  resolveBatchInterKeyMs,
  resolveSkydiveWindowHandle,
  shouldEnableBatchStopOnNoChange,
  type FusedScreenshotMode,
} from './skydive-fast-act.ts'
import type { SkydiveCapabilityService } from './skydive-capability.ts'
import type { SkydiveControlGear } from './skydive-control-kernel.ts'
import type { ActionEnvelopeSource, FastInputDispatcher } from './skydive-fast-input.ts'
import { tryExecuteSkydiveFastToolAction } from './skydive-three-plane.ts'
import { parseScreenScope } from './screen-target.ts'
import { isSkydiveTurn, recordSkydiveVerifyOutcome } from './skydive-policy.ts'
import { mergePreClickRoiBaseline, stripAndExtractPreClickRoi } from './tools-verify-roi.ts'
import type { ObservationStateRegistry } from './state.ts'
import { inferRawTargetLabel, resolveBatchOrSingleRaw } from './control-resolve.ts'
import { isExtendedBackend, runWithAbortSignal, type ObservationCaptureStore } from './tools-capture.ts'
import {
  buildCompletedStepReceipt,
  buildEscalationHint,
  buildStepDispatchOpts,
  executeDryRunBatchAction,
  executeDryRunSingleAction,
  extractEscalation,
  resolveEffectiveFastControl,
  resolveStepForDispatch,
  runControlGuarded,
  shouldEmitPointerRipple,
  type FastControlDispatchSettings,
} from './tools-fast-control.ts'
import { parseObservationAction, parseOptionalDeliveryMode, type RawActionInput } from './tools-schemas.ts'
import {
  DIRTY_RECT_HASH_TIMEOUT_MS, finalizeSkydiveControlReceipt, isRecoverableFocusError,
  isRecoverableStaleElementError, isWindowNotForeground, resolvePostActionDiagnosticHint,
  resolvePostActionDiff, resolveVerifyStatus, sampleActionBaseline,
  type ActionVerificationBaseline, type ObservationGuardStore, type ResolvedRawStep,
} from './tools-verify.ts'
import { assertControlAuthUnchanged, tryBringTargetToFront, tryResolveFreshUiaDispatch } from './tools-control-heal.ts'
import { ObservationError, READ_ONLY_ACTION_ERROR_MESSAGE, toAbortedObservationError } from './types.ts'
import type {
  BatchFailedStep,
  BatchStepReceipt,
  CoDriveEvent,
  ExtendedActionDispatchOptions,
  FastMousePoint,
  ObservationActionScalar,
  ObservationAtomicAction,
  ObservationBackend,
  ObservationControlReceipt,
  ObservationRiskTier,
  PostActionDiff,
  ResolvedFastControlSettings,
  StableWindowHandle,
} from './types.ts'
import { assertSignalNotAborted, reportObservationUnexpectedFallback } from './ui-tree-utils.ts'

export { inferRawTargetLabel }

/** Map a Skydive speed gear to its post-action fused screenshot settle override (ms). */
export function resolveSpeedGearSettleMs(gear: SkydiveControlGear | undefined): number | undefined {
  if (gear === 'turbo') return 10
  if (gear === 'fast') return 15
  return undefined
}

/** Runtime dependencies supplied by {@link ObservationController} for control action execution. */
export interface ControlExecutionRuntime {
  /** Host Cordis context. */
  readonly ctx: Context
  /** Two-tier consent manager. */
  readonly consent: ObservationConsentManager
  /** Session-scoped `pluginState` registry. */
  readonly states: ObservationStateRegistry
  /** Resolver returning the active observation backend. */
  readonly resolveBackend: () => ObservationBackend
  /** Session capture geometry and UI tree cache store. */
  readonly captureStore: ObservationCaptureStore
  /** Session password and R2 semantic guard store. */
  readonly guardStore: ObservationGuardStore
  /** CoDrive state publisher callback. */
  readonly publishCoDrive: (event: CoDriveEvent) => void
  /** Host-only acknowledgement, before post-action verification. No model-visible success is inferred. */
  readonly onInputDelivered?: () => void
  readonly onForegroundSample?: (sessionId: SessionId, action: string, fgBefore: unknown, fgAfter: unknown) => void
  readonly onVerifyTrace?: (event: {
    readonly sessionId: SessionId
    readonly callId?: string
    readonly action: string
    readonly verifyStatus: 'changed' | 'unchanged' | 'unknown'
    readonly captureMs?: number
  }) => void
  readonly onFocusLost?: (sessionId: SessionId, action: string, detail?: string) => void
  /** Verify a streamed command still belongs to the observed scene after authorization. */
  readonly beforeInput?: () => void
  /** Optional resolver returning current persisted fast-control & kill-switch preferences. */
  readonly resolveFastControl?: () => ResolvedFastControlSettings
  readonly isControlEnabled?: () => boolean
  /** Optional per-session soft mid-task redirector halting in-flight actions without revoking control consent. */
  readonly redirector?: InFlightControlRedirector
  readonly isHeld?: (sessionId: SessionId) => boolean
  readonly waitCoDriveReady?: (sessionId: SessionId, signal: AbortSignal) => Promise<void>
  readonly onExecBegin?: (sessionId: SessionId) => (() => void) | void
  readonly onExecEnd?: (sessionId: SessionId) => void
  readonly getSpeedGear?: (sessionId: SessionId) => SkydiveControlGear
  readonly fastInput?: FastInputDispatcher
  readonly capabilities?: SkydiveCapabilityService
  readonly actionSource?: ActionEnvelopeSource
  readonly callId?: string
  readonly fusedScreenshotMode?: Exclude<FusedScreenshotMode, 'none'>
  readonly awaitVerification?: boolean
  readonly onFastHandled?: (screenshotRef?: ImageAttachmentRef) => void
}

interface ControlDispatchContext {
  readonly skydive: boolean
  /** Local monotonic timestamp of the last acknowledged input in this action only. */
  deliveredAt?: number
  readonly isHeld: ControlExecutionRuntime['isHeld']
  readonly sessionId: SessionId
  readonly backend: ObservationBackend
  readonly targetLabel: string
  readonly targetKey: string
  readonly postResolved: ReturnType<typeof resolveBatchOrSingleRaw>
  readonly topDeliveryMode: 'background' | 'foreground'
  readonly multiMonitorConsented: boolean
  readonly isScreenScope: boolean
  readonly riskTier: ObservationRiskTier
  readonly cachedHandle: StableWindowHandle | undefined
  readonly fastControl: FastControlDispatchSettings
  readonly expectedGeneration: number
  readonly expectedControlGen: number
  readonly combinedSignal: AbortSignal
  readonly callerSignal: AbortSignal
  readonly inFlight: InFlightControlHandle | undefined
  readonly interKeyMs?: number
  readonly stopOnNoChange?: boolean
}

const FOREGROUND_RETRY_RE = /foreground|focus|not\s*active|occluded|unfocused|前台|聚焦|焦点/iu

type ControlLifetime = Pick<ControlDispatchContext,
  'sessionId' | 'inFlight' | 'expectedGeneration' | 'expectedControlGen' | 'callerSignal'>

function isSoftRedirectAbort(runtime: ControlExecutionRuntime, ctx: ControlLifetime): boolean {
  return (
    ctx.inFlight?.signal.aborted === true
    && !runtime.consent.getControlSignal(ctx.sessionId).aborted
    && !runtime.consent.getSessionSignal(ctx.sessionId).aborted
    && !ctx.callerSignal.aborted
    && runtime.states.generation(ctx.sessionId) === ctx.expectedGeneration
    && runtime.consent.controlGeneration(ctx.sessionId) === ctx.expectedControlGen
  )
}

function assertControlNotHeld(sessionId: SessionId, isHeld: ControlExecutionRuntime['isHeld']): void {
  if (isHeld?.(sessionId)) throw new ObservationError('CONTROL_DENIED', '用户已接管，取消当前操作。')
}

function assertCtxControlAuth(
  runtime: ControlExecutionRuntime,
  ctx: ControlDispatchContext,
  message: string,
  cause?: unknown,
): void {
  assertSignalNotAborted(ctx.combinedSignal)
  assertControlNotHeld(ctx.sessionId, ctx.isHeld)
  assertControlAuthUnchanged(runtime, ctx.sessionId, ctx.expectedGeneration, ctx.expectedControlGen, message, cause)
}

const PHYSICAL_SKYDIVE_ACTIONS: ReadonlySet<string> = new Set([
  'click',
  'double_click',
  'triple_click',
  'hover',
  'drag',
  'scroll',
  'type_text',
  'press_key',
  'hotkey',
])

async function dispatchAtomicStep(
  runtime: ControlExecutionRuntime,
  ctx: ControlDispatchContext,
  dispatched: ObservationAtomicAction,
  meta?: ExtendedActionDispatchOptions,
): Promise<Readonly<Record<string, ObservationActionScalar>>> {
  const { backend, combinedSignal: signal, sessionId } = ctx
  const invokeBackend = (): Promise<Readonly<Record<string, ObservationActionScalar>>> => {
    assertSignalNotAborted(signal)
    assertControlNotHeld(ctx.sessionId, ctx.isHeld)
    if (dispatched.kind !== 'wait') runtime.beforeInput?.()
    if (backend.performAction === undefined) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE)
    }
    if (ctx.skydive && process.platform === 'win32' && dispatched.kind !== 'wait') {
      const execute = isExtendedBackend(backend) ? backend.performExtendedAction : undefined
      if (!execute || !('verifiedPointer' in execute) || execute.verifiedPointer !== true) {
        throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', '当前驱动不支持可验证的实体鼠标输入。')
      }
      if (!PHYSICAL_SKYDIVE_ACTIONS.has(dispatched.kind) || (!ctx.cachedHandle && !ctx.isScreenScope)) {
        throw new ObservationError('INVALID_TARGET', '请先观察目标窗口或使用 target="screen"，再指定可见控件或坐标。')
      }
      const options = { ...meta, skydivePointer: true }
      return execute(dispatched, options, signal)
    }
    return isExtendedBackend(backend) && backend.performExtendedAction !== undefined
      ? backend.performExtendedAction(dispatched, meta ?? {}, signal)
      : backend.performAction(dispatched, signal, meta)
  }

  if (dispatched.kind === 'open_url') {
    if (ctx.skydive) throw new ObservationError('CONTROL_DENIED', '控屏仅允许前台图形交互。')
    return runWithAbortSignal(signal, () => openHttpsUrlInDefaultBrowser(dispatched.url))
  }
  if (dispatched.kind === 'wait') {
    const startedAt = Date.now()
    const receipt = await runWithAbortSignal(signal, invokeBackend)
    const remaining = dispatched.durationMs - (Date.now() - startedAt)
    if (remaining > 0) await waitWithAbortSignal(remaining, signal)
    return { ...receipt, performed: receipt.performed ?? 'wait' }
  }
  const delivered = await runWithAbortSignal(signal, invokeBackend).catch((error: unknown) => {
    const msg = error instanceof Error ? error.message : ''
    if (msg.startsWith('focus_lost')) runtime.onFocusLost?.(sessionId, dispatched.kind, msg)
    throw error
  })
  // Strip non-model-visible foreground snapshots before either single or batch results reach the model.
  const { observedCursorX: x, observedCursorY: y, fgBefore, fgAfter, ...receipt } = delivered
  if (fgBefore !== undefined || fgAfter !== undefined) {
    runtime.onForegroundSample?.(sessionId, dispatched.kind, fgBefore, fgAfter)
  }
  if (!ctx.skydive) return receipt
  if (receipt.escalated === true) return receipt
  // An interruption during visual verification must not resurrect stale screenshot OCR.
  if (ctx.deliveredAt === undefined) {
    runtime.captureStore.invalidateSessionScreenshotOcr(sessionId)
  }
  ctx.deliveredAt = performance.now()
  runtime.onInputDelivered?.()
  if (process.platform === 'win32' && receipt.fastMouse === true && receipt.deliveryMode === 'foreground'
    && typeof x === 'number' && typeof y === 'number' && Number.isSafeInteger(x) && Number.isSafeInteger(y)
    && !signal.aborted && !ctx.isHeld?.(sessionId)) {
    try {
      runtime.publishCoDrive({
        active: true, sessionId, phase: 'spotlight', mode: 'live', point: { x, y }, pointerConfirmed: true,
        requireConfirmedPointer: true,
        ripple: dispatched.kind === 'click' || dispatched.kind === 'double_click' || dispatched.kind === 'triple_click',
      })
    } catch (error) {
      reportObservationUnexpectedFallback('Skydive cursor display', error, 'policy')
    }
  }
  return receipt
}

function visualProbeOptions(ctx: ControlDispatchContext) {
  return ctx.skydive ? {
    skipUiaProbe: true,
    ...pickDefined({ targetWindowHandle: ctx.isScreenScope ? undefined : ctx.cachedHandle }),
  } : {}
}

/** Retry only the observation, never the input. Share the fused screenshot's settle interval. */
async function verifyDeliveredAction(
  runtime: ControlExecutionRuntime,
  ctx: ControlDispatchContext,
  baseline: ActionVerificationBaseline,
  finalSample?: ActionVerificationBaseline,
): Promise<PostActionDiff> {
  const { backend, targetLabel, combinedSignal, deliveredAt } = ctx
  const options = { ...visualProbeOptions(ctx), ...pickDefined({ finalSample }) }
  const first = await resolvePostActionDiff(backend, targetLabel, baseline, combinedSignal, options)
  if (deliveredAt === undefined || first.changed || finalSample || (!baseline.roi && !baseline.luma)) return first
  const effectiveSettleMs = ctx.skydive
    ? (resolveSpeedGearSettleMs(runtime.getSpeedGear?.(ctx.sessionId)) ?? DEFAULT_FUSED_SETTLE_MS)
    : DEFAULT_FUSED_SETTLE_MS
  const remaining = effectiveSettleMs - (performance.now() - deliveredAt)
  if (remaining <= 0) return first
  await waitWithAbortSignal(Math.ceil(remaining), combinedSignal)
  assertCtxControlAuth(runtime, ctx, 'observation: 操作后复核已取消，未再次采样')
  const budget = Math.floor(DIRTY_RECT_HASH_TIMEOUT_MS - (performance.now() - deliveredAt))
  if (budget <= 0) return first
  const probeSignal = AbortSignal.any([combinedSignal, AbortSignal.timeout(budget)])
  return resolvePostActionDiff(backend, targetLabel, baseline, probeSignal, options)
}

async function executeBatchControlAction(
  runtime: ControlExecutionRuntime,
  ctx: ControlDispatchContext,
  steps: readonly ObservationAtomicAction[],
  preResolvedFirstBounds: { readonly x: number; readonly y: number; readonly w: number; readonly h: number } | undefined,
): Promise<ObservationControlReceipt> {
  const {
    sessionId, backend, targetLabel, postResolved, topDeliveryMode,
    multiMonitorConsented, isScreenScope, riskTier, cachedHandle, fastControl, combinedSignal,
  } = ctx

  const preparedSteps = steps.map((step, idx) => {
    const meta = postResolved.stepMeta[idx]
    const resolved = resolveStepForDispatch(runtime.captureStore, sessionId, targetLabel, step, meta?.fromZoom, meta?.zoomId)
    return { step, elementId: postResolved.stepElementIds[idx], meta, resolved }
  })
  const completedSteps: BatchStepReceipt[] = []
  const buildBatchRedirectReceipt = () => buildRedirectControlReceipt({
    reason: ctx.inFlight?.getReason() ?? 'user_steer',
    coordinateSpace: 'screen',
    deliveryMode: topDeliveryMode,
    riskTier,
    mouseSpeed: fastControl.mouseSpeed,
    cornerFailSafe: fastControl.cornerFailSafe,
    batch: { totalSteps: steps.length, completedSteps },
  })

  return runWithSoftRedirectGuard(
    { isSoftRedirect: () => isSoftRedirectAbort(runtime, ctx), buildReceipt: buildBatchRedirectReceipt },
    async () => {
      if (fastControl.dryRun) {
        return executeDryRunBatchAction({
          sessionId,
          targetLabel,
          preparedSteps,
          ...pickDefined({ preResolvedFirstBounds }),
          deliveryMode: topDeliveryMode,
          riskTier,
          fastControl,
          signal: combinedSignal,
          beginLease: () => runtime.consent.beginActiveLease(sessionId, 'control', targetLabel),
          publishCoDrive: runtime.publishCoDrive,
          assertAuth: (msg) => { assertCtxControlAuth(runtime, ctx, msg) },
        })
      }

      const batchPhase: 'spotlight' | 'background' = topDeliveryMode === 'foreground' ? 'spotlight' : 'background'
      const firstPointerStep = batchPhase === 'spotlight'
        ? preparedSteps.find(item => shouldEmitPointerRipple(item.step, item.resolved.screenCoords !== undefined))
        : undefined
      const firstCoordsStep = batchPhase === 'spotlight'
        ? preparedSteps.find(item => item.resolved.screenCoords !== undefined)
        : undefined
      const firstSpotlightPoint = firstPointerStep?.resolved.screenCoords ?? firstCoordsStep?.resolved.screenCoords
      let batchRoiPoint: FastMousePoint | undefined
      for (let idx = preparedSteps.length - 1; idx >= 0; idx -= 1) {
        const pt = preparedSteps[idx]?.resolved.screenCoords
        if (pt !== undefined) {
          batchRoiPoint = pt
          break
        }
      }

      return runControlGuarded(
        {
          sessionId,
          targetLabel,
          phase: batchPhase,
          ...pickDefined({ targetRect: preResolvedFirstBounds, point: firstSpotlightPoint }),
          ...(batchPhase === 'spotlight' ? { mode: 'live' as const, ripple: !ctx.skydive && firstPointerStep !== undefined } : {}),
          revokeMessage: 'observation: 控制授权在执行前已被撤销，已拦截批量键鼠操作',
          beginLease: () => runtime.consent.beginActiveLease(sessionId, 'control', targetLabel),
          publishCoDrive: runtime.publishCoDrive,
          assertAuth: (msg) => { assertCtxControlAuth(runtime, ctx, msg) },
        },
        async () => {
          const baseline = await sampleActionBaseline(
            backend,
            targetLabel,
            combinedSignal,
            {
              ...(batchRoiPoint === undefined ? {} : { roiPoint: batchRoiPoint }),
              ...visualProbeOptions(ctx),
            },
          )
          assertSignalNotAborted(combinedSignal)

          let failedStep: BatchFailedStep | undefined
          let finalSample: typeof baseline | undefined
          let stopReason: 'no_visual_change' | 'verification_unavailable' | 'backend_incomplete' | undefined
          let batchEscalation: { readonly target: string; readonly reason: string } | undefined
          const enableEarlyStop = shouldEnableBatchStopOnNoChange(ctx.stopOnNoChange, ctx.skydive, steps)
          const skydiveBatchEligible = !ctx.skydive || (
            (process.platform !== 'win32' || (
              isExtendedBackend(backend)
              && backend.performExtendedAction !== undefined
              && 'verifiedPointer' in backend.performExtendedAction
              && backend.performExtendedAction.verifiedPointer === true
            ))
            && (ctx.cachedHandle !== undefined || ctx.isScreenScope)
            && preparedSteps.every(item => PHYSICAL_SKYDIVE_ACTIONS.has(item.step.kind) || item.step.kind === 'wait')
          )
          const canUseSingleHopBatch =
            skydiveBatchEligible && !enableEarlyStop && isExtendedBackend(backend)
            && backend.performBatchAction !== undefined
            && preparedSteps.every(item => (item.meta?.deliveryMode ?? topDeliveryMode) === topDeliveryMode)

          if (canUseSingleHopBatch && backend.performBatchAction !== undefined) {
            const performBatch = backend.performBatchAction
            const stepDispatchOptions = preparedSteps.map(item => pickDefined({
              elementToken: item.meta?.elementToken,
              snapshotId: item.meta?.snapshotId,
              fromZoom: item.resolved.remappedFromZoom ? undefined : item.meta?.fromZoom,
            }))
            const batchDispatchOpts: ExtendedActionDispatchOptions & { readonly skydivePointer?: true } = {
              deliveryMode: topDeliveryMode,
              ...(ctx.skydive ? { skydivePointer: true } : {}),
              ...pickDefined({
                multiMonitorConsented: multiMonitorConsented ? true : undefined,
                targetWindowHandle: cachedHandle,
                stepDispatchOptions: stepDispatchOptions.some(opt => Object.keys(opt).length > 0) ? stepDispatchOptions : undefined,
                mouseSpeed: fastControl.mouseSpeed,
                cornerFailSafe: fastControl.cornerFailSafe,
              }),
            }
            const dispatchedSteps = preparedSteps.map(p => p.resolved.dispatched)
            if (preparedSteps.some(item => item.step.kind !== 'wait')) runtime.beforeInput?.()
            let batchRes = await runWithAbortSignal(combinedSignal, () => performBatch(dispatchedSteps, batchDispatchOpts, combinedSignal))
            if (
              !batchRes.batchSucceeded
              && batchRes.completedCount === 0
              && topDeliveryMode === 'foreground'
              && riskTier !== 'R2'
              && !isScreenScope
              && batchRes.failedStep !== undefined
              && FOREGROUND_RETRY_RE.test(batchRes.failedStep.error)
              && await tryBringTargetToFront(runtime, sessionId, targetLabel, backend, cachedHandle, combinedSignal)
            ) {
              assertSignalNotAborted(combinedSignal)
              batchRes = await runWithAbortSignal(combinedSignal, () => performBatch(dispatchedSteps, batchDispatchOpts, combinedSignal))
            }
            for (let i = 0; i < batchRes.completedSteps.length; i += 1) {
              const item = preparedSteps[i]
              if (item === undefined) break
              const rawPerf = batchRes.completedSteps[i]?.performed
              const performed = typeof rawPerf === 'string' || typeof rawPerf === 'number' || typeof rawPerf === 'boolean'
                ? rawPerf
                : item.step.kind
              completedSteps.push(buildCompletedStepReceipt(i, item.step.kind, performed, item.resolved, item.elementId))
            }
            if (ctx.skydive && completedSteps.some(s => s.action !== 'wait')) {
              if (ctx.deliveredAt === undefined) runtime.captureStore.invalidateSessionScreenshotOcr(sessionId)
              ctx.deliveredAt = performance.now()
              runtime.onInputDelivered?.()
            }
            if (isSoftRedirectAbort(runtime, ctx)) return buildBatchRedirectReceipt()
            assertSignalNotAborted(combinedSignal)
            if (!batchRes.batchSucceeded || batchRes.completedCount !== steps.length || completedSteps.length !== steps.length) {
              stopReason = 'backend_incomplete'
            }
            if (batchRes.failedStep !== undefined) {
              failedStep = batchRes.failedStep
              if (failedStep.code === 'CONTROL_DENIED' && /升级为前台输入|ActionEscalation|route_unavailable/iu.test(failedStep.error)) {
                batchEscalation = {
                  target: 'foreground',
                  reason: /\(([^)]+)\)\s*$/u.exec(failedStep.error)?.[1]?.trim() || 'route_unavailable',
                }
              }
            }
          } else {
            const interKeyMs = resolveBatchInterKeyMs(ctx.interKeyMs, enableEarlyStop ? DEFAULT_SKYDIVE_INTER_KEY_MS : 0)
            const roiCenter = preResolvedFirstBounds !== undefined
              ? {
                x: Math.round(preResolvedFirstBounds.x + preResolvedFirstBounds.w / 2),
                y: Math.round(preResolvedFirstBounds.y + preResolvedFirstBounds.h / 2),
              }
              : batchRoiPoint
            // Reuse the verification baseline unless the first element needs a distinct ROI.
            const probeOptions = { ...visualProbeOptions(ctx), ...pickDefined({ roiPoint: roiCenter }), skipUiaProbe: true }
            const distinctRoi = roiCenter?.x !== batchRoiPoint?.x || roiCenter?.y !== batchRoiPoint?.y
            let prevProbe = enableEarlyStop && distinctRoi
              ? await sampleActionBaseline(backend, targetLabel, combinedSignal, probeOptions)
              : baseline
            for (let idx = 0; idx < preparedSteps.length; idx += 1) {
              assertCtxControlAuth(runtime, ctx, `observation: 控制授权已在批量执行第 ${String(idx + 1)} 步前被撤销，已停止后续步骤`)
              const item = preparedSteps[idx]
              if (item === undefined) continue
              try {
                const stepDeliveryMode = item.meta?.deliveryMode ?? topDeliveryMode
                const forwardStepFromZoom = !item.resolved.remappedFromZoom && item.meta?.fromZoom === true
                const receipt = await dispatchAtomicStep(
                  runtime,
                  ctx,
                  item.resolved.dispatched,
                  buildStepDispatchOpts(
                    stepDeliveryMode,
                    item.meta,
                    forwardStepFromZoom,
                    multiMonitorConsented,
                    cachedHandle,
                    fastControl,
                  ),
                )
                const stepEscalation = extractEscalation(receipt)
                if (stepEscalation !== undefined) {
                  batchEscalation = stepEscalation
                  failedStep = {
                    stepIndex: idx,
                    action: item.step.kind,
                    code: 'CONTROL_DENIED',
                    error: `observation: 后台控制未送达，需要升级为前台输入 (${stepEscalation.reason})`,
                  }
                  break
                }
                completedSteps.push(
                  buildCompletedStepReceipt(idx, item.step.kind, receipt.performed ?? item.step.kind, item.resolved, item.elementId),
                )
                if (idx < preparedSteps.length - 1 && (interKeyMs > 0 || enableEarlyStop)) {
                  if (ctx.skydive && enableEarlyStop && !prevProbe.roi && !prevProbe.luma) {
                    stopReason = 'verification_unavailable'
                    break
                  }
                  const elapsed = ctx.deliveredAt === undefined || item.step.kind === 'wait' ? 0 : performance.now() - ctx.deliveredAt
                  if (elapsed < interKeyMs) await waitWithAbortSignal(Math.ceil(interKeyMs - elapsed), combinedSignal)
                  if (enableEarlyStop) {
                    assertCtxControlAuth(runtime, ctx, 'observation: 批量操作复核已取消，已停止后续步骤')
                    const nextProbe = await sampleActionBaseline(backend, targetLabel, combinedSignal, probeOptions)
                    assertSignalNotAborted(combinedSignal)
                    const mad = compareBatchStepVisualProbes(prevProbe, nextProbe)
                    if (mad === undefined || mad < BATCH_STEP_VISUAL_CHANGE_THRESHOLD) {
                      stopReason = mad === undefined ? 'verification_unavailable' : 'no_visual_change'
                      if (ctx.skydive && !distinctRoi && mad !== undefined) finalSample = nextProbe
                      break
                    }
                    prevProbe = nextProbe
                  }
                }
              } catch (error: unknown) {
                if (combinedSignal.aborted) throw toAbortedObservationError(combinedSignal.reason)
                assertControlAuthUnchanged(
                  runtime,
                  sessionId,
                  ctx.expectedGeneration,
                  ctx.expectedControlGen,
                  'observation: 控制授权已在批量执行期间被撤销，已中止后续步骤',
                  error,
                )
                const obsErr = error instanceof ObservationError ? error : new ObservationError('BACKEND_FAILED', errorMessage(error), { cause: error })
                failedStep = { stepIndex: idx, action: item.step.kind, code: obsErr.code, error: obsErr.message }
                break
              }
            }
          }

          const postActionDiff: PostActionDiff = ctx.skydive && stopReason === 'verification_unavailable'
            ? { changed: false, verificationSource: 'none' }
            : await verifyDeliveredAction(runtime, ctx, baseline, finalSample)
          const batchSucceeded = failedStep === undefined && stopReason === undefined && completedSteps.length === steps.length
          const diagnosticHint = batchEscalation !== undefined
            ? buildEscalationHint(batchEscalation.target, batchEscalation.reason)
            : (steps.every(step => step.kind === 'wait')
              ? undefined
              : resolvePostActionDiagnosticHint({
                actionKind: 'batch',
                skydive: ctx.skydive,
                targetLabel,
                coordinateSpace: 'screen',
                hasCoordinates: false,
                usedElementId: false,
                postActionDiff,
                ...pickDefined({ failedStep }),
              }))
          return {
            performed: 'batch',
            coordinateSpace: 'screen',
            deliveryMode: topDeliveryMode,
            riskTier,
            mouseSpeed: fastControl.mouseSpeed,
            cornerFailSafe: fastControl.cornerFailSafe,
            batchSucceeded,
            ...(!batchSucceeded ? { partial: completedSteps.length > 0, stopReason: failedStep ? 'step_failed' : stopReason ?? 'backend_incomplete' } : {}),
            totalSteps: steps.length,
            completedCount: completedSteps.length,
            completedSteps,
            postActionDiff,
            ...pickDefined({
              failedStep,
              escalated: batchEscalation !== undefined ? true : undefined,
              escalation: batchEscalation,
              diagnosticHint: stopReason === 'no_visual_change' || stopReason === 'verification_unavailable'
                ? `${stopReason === 'no_visual_change' ? '未检测到画面变化' : '无法核验画面变化'}，已停止剩余步骤。先检查当前画面，勿重复执行已发送的操作。`
                : diagnosticHint,
            }),
          }
        },
      )
    },
  )
}

async function executeSingleControlAction(
  runtime: ControlExecutionRuntime,
  ctx: ControlDispatchContext,
  validated: ObservationAtomicAction,
): Promise<ObservationControlReceipt> {
  const {
    sessionId, backend, targetLabel, postResolved, topDeliveryMode,
    multiMonitorConsented, isScreenScope, riskTier, cachedHandle, fastControl, expectedGeneration, expectedControlGen, combinedSignal,
  } = ctx

  const singleMeta = postResolved.stepMeta[0]
  const singleFromZoom = singleMeta?.fromZoom === true
  const singleDeliveryMode = singleMeta?.deliveryMode ?? topDeliveryMode
  const stepResolved = resolveStepForDispatch(
    runtime.captureStore, sessionId, targetLabel, validated, singleFromZoom, singleMeta?.zoomId,
  )
  const forwardSingleFromZoom = !stepResolved.remappedFromZoom && singleFromZoom
  const buildSingleRedirectReceipt = () => buildRedirectControlReceipt({
    reason: ctx.inFlight?.getReason() ?? 'user_steer',
    coordinateSpace: stepResolved.coordinateSpace,
    deliveryMode: singleDeliveryMode,
    riskTier,
    mouseSpeed: fastControl.mouseSpeed,
    cornerFailSafe: fastControl.cornerFailSafe,
  })

  return runWithSoftRedirectGuard(
    { isSoftRedirect: () => isSoftRedirectAbort(runtime, ctx), buildReceipt: buildSingleRedirectReceipt },
    async () => {
      if (fastControl.dryRun) {
        return executeDryRunSingleAction({
          sessionId,
          targetLabel,
          validated,
          stepResolved,
          deliveryMode: singleDeliveryMode,
          riskTier,
          fastControl,
          ...pickDefined({
            resolvedElementId: postResolved.resolvedElementId,
            elementNode: singleMeta?.elementNode,
          }),
          signal: combinedSignal,
          beginLease: () => runtime.consent.beginActiveLease(sessionId, 'control', targetLabel),
          publishCoDrive: runtime.publishCoDrive,
          assertAuth: (msg) => { assertCtxControlAuth(runtime, ctx, msg) },
        })
      }

      const singlePhase: 'spotlight' | 'background' = singleDeliveryMode === 'foreground' ? 'spotlight' : 'background'
      const singleSpotlightPoint = singlePhase === 'spotlight' ? stepResolved.screenCoords : undefined

      return runControlGuarded(
        {
          sessionId,
          targetLabel,
          phase: singlePhase,
          ...pickDefined({ targetRect: singleMeta?.elementNode?.bounds, point: singleSpotlightPoint }),
          ...(singlePhase === 'spotlight'
            ? { mode: 'live' as const, ripple: !ctx.skydive && shouldEmitPointerRipple(validated, singleSpotlightPoint !== undefined) }
            : {}),
          revokeMessage: 'observation: 控制授权在执行前已被撤销，已拦截键鼠操作',
          beginLease: () => runtime.consent.beginActiveLease(sessionId, 'control', targetLabel),
          publishCoDrive: runtime.publishCoDrive,
          assertAuth: (msg) => { assertCtxControlAuth(runtime, ctx, msg) },
        },
        async () => {
          let currentAction = stepResolved.dispatched
          let currentMeta = singleMeta
          let currentScreenCoords = stepResolved.screenCoords
          let currentHandle = cachedHandle
          let selfHealed: 'bring_to_front' | 'uia_re_resolve' | undefined
          const canSelfHeal = !ctx.skydive && validated.kind !== 'wait' && riskTier !== 'R2' && !isScreenScope
          const isUiaTargetedStep =
            postResolved.resolvedElementId !== undefined
            || singleMeta?.elementToken !== undefined
            || singleMeta?.snapshotId !== undefined
            || validated.kind === 'invoke_element'
            || validated.kind === 'set_value'

          const executeSingleAttempt = async (
            attemptAction: ObservationAtomicAction,
            attemptMeta: ResolvedRawStep | undefined,
            attemptHandle: StableWindowHandle | undefined,
            useZoomForward: boolean,
            attemptScreenCoords: FastMousePoint | undefined,
          ) => {
            assertCtxControlAuth(runtime, ctx, 'observation: 控制授权在执行前已被撤销，已拦截键鼠操作')
            const baseline = await sampleActionBaseline(
              backend,
              targetLabel,
              combinedSignal,
              {
                ...(attemptScreenCoords === undefined ? {} : { roiPoint: attemptScreenCoords }),
                ...visualProbeOptions(ctx),
              },
            )
            assertSignalNotAborted(combinedSignal)
            const isClickKind = attemptAction.kind === 'click' || attemptAction.kind === 'double_click' || attemptAction.kind === 'triple_click'
            const stepDispatchOpts = buildStepDispatchOpts(
              singleDeliveryMode, attemptMeta, useZoomForward, multiMonitorConsented, attemptHandle, fastControl,
            )
            const rawReceipt = await dispatchAtomicStep(
              runtime, ctx, attemptAction,
              {
                ...stepDispatchOpts,
                ...(isClickKind && singleDeliveryMode === 'foreground' ? { capturePreClickRoi: true } : {}),
              },
            )
            const { cleanReceipt, preClickRoi, preClickRoiPoint } = stripAndExtractPreClickRoi(rawReceipt)
            const effectiveBaseline = mergePreClickRoiBaseline(baseline, preClickRoi, preClickRoiPoint) ?? baseline
            const diff = await verifyDeliveredAction(runtime, ctx, effectiveBaseline)
            return { receipt: cleanReceipt as Readonly<Record<string, ObservationActionScalar>>, diff }
          }

          const retryWithUiaRefresh = async (requireChangedNode: boolean) => {
            const refreshed = await tryResolveFreshUiaDispatch(runtime, {
              sessionId, backend, targetLabel, action: currentAction, currentMeta,
              resolvedElementId: postResolved.resolvedElementId, expectedGeneration, expectedControlGen,
              signal: combinedSignal, currentHandle, requireChangedNode,
            })
            if (refreshed === undefined) return undefined
            currentAction = refreshed.action
            currentMeta = refreshed.meta
            if (refreshed.screenCoords !== undefined) currentScreenCoords = refreshed.screenCoords
            if (refreshed.handle !== undefined) currentHandle = refreshed.handle
            selfHealed = 'uia_re_resolve'
            return executeSingleAttempt(currentAction, currentMeta, currentHandle, false, currentScreenCoords)
          }

          let backendReceipt: Readonly<Record<string, ObservationActionScalar>>
          let postActionDiff: PostActionDiff
          const retryBringToFront = () => {
            selfHealed = 'bring_to_front'
            return executeSingleAttempt(currentAction, currentMeta, currentHandle, forwardSingleFromZoom, currentScreenCoords)
          }
          try {
            ;({ receipt: backendReceipt, diff: postActionDiff } = await executeSingleAttempt(
              currentAction, currentMeta, currentHandle, forwardSingleFromZoom, currentScreenCoords,
            ))
          } catch (firstErr: unknown) {
            if (combinedSignal.aborted) throw toAbortedObservationError(combinedSignal.reason)
            if (!canSelfHeal) throw firstErr
            if (
              singleDeliveryMode === 'foreground'
              && isRecoverableFocusError(firstErr)
              && await tryBringTargetToFront(runtime, sessionId, targetLabel, backend, currentHandle, combinedSignal)
            ) {
              ;({ receipt: backendReceipt, diff: postActionDiff } = await retryBringToFront())
            } else if (isUiaTargetedStep && isRecoverableStaleElementError(firstErr)) {
              const retryOutcome = await retryWithUiaRefresh(false)
              if (retryOutcome === undefined) throw firstErr
              ;({ receipt: backendReceipt, diff: postActionDiff } = retryOutcome)
            } else {
              throw firstErr
            }
          }

          if (canSelfHeal && selfHealed === undefined && backendReceipt.escalated !== true && !postActionDiff.changed && postActionDiff.verificationSource !== 'none') {
            if (
              singleDeliveryMode === 'foreground'
              && isWindowNotForeground(targetLabel, postActionDiff.activeWindowAfter)
              && await tryBringTargetToFront(runtime, sessionId, targetLabel, backend, currentHandle, combinedSignal)
            ) {
              ;({ receipt: backendReceipt, diff: postActionDiff } = await retryBringToFront())
            } else if (isUiaTargetedStep && !isWindowNotForeground(targetLabel, postActionDiff.activeWindowAfter)) {
              const retryOutcome = await retryWithUiaRefresh(true)
              if (retryOutcome !== undefined) {
                backendReceipt = retryOutcome.receipt
                postActionDiff = retryOutcome.diff
              }
            }
          }

          const escalation = extractEscalation(backendReceipt)
          const diagnosticHint = escalation !== undefined
            ? buildEscalationHint(escalation.target, escalation.reason)
            : resolvePostActionDiagnosticHint({
              actionKind: validated.kind,
              skydive: ctx.skydive,
              targetLabel,
              coordinateSpace: stepResolved.coordinateSpace,
              hasCoordinates: stepResolved.inputCoords !== undefined,
              usedElementId: postResolved.resolvedElementId !== undefined,
              postActionDiff,
            })
          return {
            ...backendReceipt,
            performed: backendReceipt.performed ?? validated.kind,
            coordinateSpace: stepResolved.coordinateSpace,
            deliveryMode: singleDeliveryMode,
            riskTier,
            mouseSpeed: fastControl.mouseSpeed,
            cornerFailSafe: fastControl.cornerFailSafe,
            ...pickDefined({
              selfHealed,
              escalation,
              inputCoords: stepResolved.inputCoords,
              screenCoords: currentScreenCoords,
              toInputCoords: stepResolved.toInputCoords,
              toScreenCoords: stepResolved.toScreenCoords,
              resolvedElementId: postResolved.resolvedElementId,
              diagnosticHint,
            }),
            postActionDiff,
          }
        },
      )
    },
  )
}

/**
 * Validate parameters and cached geometry prior to requesting Tier 2 `control` consent,
 * guard against mid-confirmation revocation, and dispatch atomic or batch desktop input actions.
 * @param runtime - Host runtime dependencies supplied by {@link ObservationController}.
 * @param agent - Live root Agent owning the session.
 * @param raw - Raw tool parameters describing the requested input action.
 * @param signal - Caller cancellation signal.
 * @returns Backend execution receipt with coordinate mapping and post-action verification details.
 */
async function executeTransactionalControlActionFlow(input: {
  readonly runtime: ControlExecutionRuntime
  readonly agent: Agent
  readonly raw: RawActionInput
  readonly signal: AbortSignal
  readonly skydive: boolean
  readonly sessionId: SessionId
  readonly inferredTarget: string
  readonly preResolved: ReturnType<typeof resolveBatchOrSingleRaw>
  readonly preliminary: ReturnType<typeof parseObservationAction>
  readonly prelimSteps: readonly ObservationAtomicAction[]
  readonly preliminaryTarget: string
  readonly initialControl: FastControlDispatchSettings
  readonly isHeld: ControlExecutionRuntime['isHeld']
}): Promise<ObservationControlReceipt> {
  const {
    runtime, agent, raw, signal, skydive, sessionId, inferredTarget,
    preResolved, preliminary, prelimSteps, preliminaryTarget, initialControl, isHeld,
  } = input
  const expectedGeneration = runtime.states.generation(sessionId)
  const expectedControlGen = runtime.consent.controlGeneration(sessionId)
  const inFlight = runtime.redirector?.begin(sessionId)
  const lifetime = { sessionId, expectedGeneration, expectedControlGen, inFlight, callerSignal: signal }
  const releaseExec = runtime.onExecBegin?.(sessionId)
  try {
    // Register before the first await so takeover cancels readiness, security scans and consent too.
    const combinedSignal = AbortSignal.any([
      runtime.consent.getSessionSignal(sessionId),
      runtime.consent.getControlSignal(sessionId),
      signal,
      ...(inFlight ? [inFlight.signal] : []),
    ])
    assertSignalNotAborted(combinedSignal)
    if (skydive && !initialControl.dryRun && runtime.waitCoDriveReady && prelimSteps.some(step => step.kind !== 'wait')) {
      await runtime.waitCoDriveReady(sessionId, combinedSignal)
    }
    assertSignalNotAborted(combinedSignal)
    assertControlNotHeld(sessionId, isHeld)
    const guardCheckedPre = resolveBatchOrSingleRaw(runtime, sessionId, raw, inferredTarget, skydive)

    const riskContext = runtime.guardStore.buildControlRiskContext({
      captureStore: runtime.captureStore,
      states: runtime.states,
      sessionId,
      raw,
      stepMeta: guardCheckedPre.stepMeta,
      fallbackTargetLabel: preliminaryTarget,
    })
    const classifiedRisk = classifyObservationRisk({
      tier: 'control',
      rawTarget: preliminary.target ?? preliminaryTarget,
      ...riskContext.riskInput,
    })

    const target = await runtime.consent.authorize(agent, 'control', preliminary.target, combinedSignal, riskContext)
    assertSignalNotAborted(combinedSignal)
    assertControlNotHeld(sessionId, isHeld)
    assertControlAuthUnchanged(
      runtime,
      sessionId,
      expectedGeneration,
      expectedControlGen,
      'observation: 控制授权在确认期间已被撤销或轮次已中止，已拒绝执行键鼠操作',
    )
    assertLiveRootAgent(runtime.ctx, agent)

    const postResolved = resolveBatchOrSingleRaw(runtime, sessionId, raw, target.label, skydive)
    const validated = parseObservationAction(postResolved.resolvedRaw, target.label)
    const isScreenScope = parseScreenScope(target.label) !== undefined
    const multiMonitorConsented = isScreenScope && parseScreenScope(target.label)?.kind !== 'primary'
    const topDeliveryMode = skydive ? 'foreground' : parseOptionalDeliveryMode(raw.delivery_mode ?? raw.deliveryMode)
      ?? (isScreenScope || process.platform === 'win32' ? 'foreground' : 'background')
    const cachedTree = runtime.captureStore.getUiTree(sessionId)
    const targetKey = normalizeObservationTarget(target.label).key
    const baseHandle = cachedTree?.targetKey === targetKey ? cachedTree.windowHandle : undefined
    const cachedHandle = isScreenScope
      ? undefined
      : skydive
        ? resolveSkydiveWindowHandle({
          targetKey,
          targetLabel: target.label,
          ...pickDefined({
            cachedHandle: baseHandle,
            geometry: runtime.captureStore.getGeometry(sessionId, targetKey),
            snapshot: runtime.states.current(sessionId) ?? undefined,
          }),
          lastWindows: runtime.captureStore.getLastWindows(sessionId),
        })
        : baseHandle
    const fastControl = resolveEffectiveFastControl(runtime.resolveFastControl, raw)
    if (skydive && initialControl.dryRun && !fastControl.dryRun) {
      throw new ObservationError('CONTROL_DENIED', '预演设置已更改，请重新确认后再操作。')
    }

    const backend = runtime.resolveBackend()
    if (backend.performAction === undefined) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE)
    }

    const dispatchCtx: ControlDispatchContext = {
      skydive,
      ...lifetime,
      isHeld,
      backend,
      targetLabel: target.label,
      targetKey,
      postResolved,
      topDeliveryMode,
      multiMonitorConsented,
      isScreenScope,
      riskTier: classifiedRisk.rule.tier,
      cachedHandle,
      fastControl,
      combinedSignal,
      ...pickDefined({
        interKeyMs: raw.inter_key_ms ?? raw.interKeyMs,
        stopOnNoChange: raw.stop_on_no_change ?? raw.stopOnNoChange,
      }),
    }

    let receipt = await (validated.kind === 'batch'
      ? executeBatchControlAction(runtime, dispatchCtx, validated.steps, preResolved.stepMeta[0]?.elementNode?.bounds)
      : executeSingleControlAction(runtime, dispatchCtx, validated))
    const willRunFusedInCaller = runtime.fusedScreenshotMode !== undefined && !receipt.dryRun && !receipt.redirected && !receipt.escalated
    if (skydive && validated.kind !== 'wait' && receipt.postActionDiff !== undefined && !willRunFusedInCaller) {
      const verifyStatus = resolveVerifyStatus(receipt.postActionDiff)
      runtime.onVerifyTrace?.({
        sessionId,
        ...(runtime.callId === undefined ? {} : { callId: runtime.callId }),
        action: validated.kind,
        verifyStatus,
        ...(receipt.fusedCaptureMs === undefined ? {} : { captureMs: receipt.fusedCaptureMs }),
      })
      receipt = finalizeSkydiveControlReceipt({
        receipt, actionKind: validated.kind, targetLabel: target.label, hasFusedScreenshot: false,
        recordVerifyOutcome: status => recordSkydiveVerifyOutcome(agent.ctx, sessionId, status),
      })
    }
    const isUrlLaunch = validated.kind === 'open_url'
    if (dispatchCtx.deliveredAt !== undefined) {
      if (isUrlLaunch) runtime.capabilities?.invalidate(sessionId)
      else if (!receipt.redirected && receipt.escalated !== true) runtime.capabilities?.prepare(sessionId, { targetLabel: target.label })
      return receipt.redirected
        ? { ...receipt, diagnosticHint: '用户已打断操作。已有键鼠输入送达，效果尚未核实。先查看最新界面，勿重复发送旧操作。' }
        : receipt
    }
    const performedInput = !fastControl.dryRun
      && receipt.escalated !== true
      && (validated.kind === 'batch'
        ? (receipt.completedSteps?.some(step => step.action !== 'wait') ?? false)
        : validated.kind !== 'wait' && receipt.redirected !== true)
    if (performedInput) {
      runtime.captureStore.invalidateSessionScreenshotOcr(sessionId)
      if (isUrlLaunch) {
        runtime.capabilities?.invalidate(sessionId)
      } else {
        runtime.capabilities?.prepare(sessionId, { targetLabel: target.label })
      }
    }
    return receipt
  } catch (error: unknown) {
    if (!isSoftRedirectAbort(runtime, lifetime)) throw error
    return {
      performed: 'interrupted_for_redirect',
      redirected: true,
      redirectReason: inFlight?.getReason() ?? 'user_steer',
      coordinateSpace: 'screen',
      diagnosticHint: REDIRECT_DIAGNOSTIC_HINT,
    }
  } finally {
    inFlight?.done()
    if (typeof releaseExec === 'function') releaseExec()
    else runtime.onExecEnd?.(sessionId)
  }
}

export async function executeControlActionFlow(
  runtime: ControlExecutionRuntime,
  agent: Agent,
  raw: RawActionInput,
  signal: AbortSignal,
): Promise<ObservationControlReceipt> {
  assertLiveRootAgent(runtime.ctx, agent)
  const skydive = isSkydiveTurn(agent)
  if (runtime.isControlEnabled?.() === false) {
    throw new ObservationError('CONTROL_DENIED', 'observation: 当前尚未开启桌面控制开关，请在设置中开启桌面控制')
  }
  if (runtime.resolveBackend().performAction === undefined) {
    throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE)
  }
  const sessionId = agent.session.id
  const inferredTarget = inferRawTargetLabel(runtime.captureStore, sessionId, raw)
  const preResolved = resolveBatchOrSingleRaw(runtime, sessionId, raw, inferredTarget, skydive)
  const preliminary = parseObservationAction(preResolved.resolvedRaw, inferredTarget)
  const prelimSteps = preliminary.kind === 'batch' ? preliminary.steps : [preliminary]
  if (skydive && (preResolved.stepMeta.some(meta => meta.deliveryMode === 'background')
    || prelimSteps.some(step => !PHYSICAL_SKYDIVE_ACTIONS.has(step.kind) && step.kind !== 'wait'))) {
    throw new ObservationError('CONTROL_DENIED', '控屏仅允许前台图形交互。')
  }
  const preliminaryTarget = preliminary.target ?? inferredTarget
  for (const [idx, step] of prelimSteps.entries()) {
    const meta = preResolved.stepMeta[idx]
    resolveStepForDispatch(runtime.captureStore, sessionId, preliminaryTarget, step, meta?.fromZoom, meta?.zoomId)
  }
  const initialControl = resolveEffectiveFastControl(runtime.resolveFastControl, raw)
  const isHeld = skydive ? runtime.isHeld : undefined
  assertSignalNotAborted(signal)
  assertControlNotHeld(sessionId, isHeld)

  if (skydive && runtime.fastInput !== undefined && runtime.capabilities !== undefined
    && !initialControl.dryRun && preliminary.kind !== 'batch' && preliminary.kind !== 'wait') {
    if (runtime.capabilities.get(sessionId) === undefined) {
      const canPrepare = parseScreenScope(preliminaryTarget) === undefined
        || runtime.consent.hasSessionGrant(sessionId, 'control', 'screen')
        || runtime.consent.grantTarget(sessionId, 'control', 'screen')
      if (canPrepare) runtime.capabilities.prepare(sessionId, { targetLabel: preliminaryTarget })
    }
    const fastAttempt = await tryExecuteSkydiveFastToolAction({
      sessionId,
      fastInput: runtime.fastInput,
      capabilities: runtime.capabilities,
      captureStore: runtime.captureStore,
      guardStore: runtime.guardStore,
      states: runtime.states,
      raw,
      preliminary,
      preliminaryTarget,
      stepMeta: preResolved.stepMeta,
      fastControl: initialControl,
      onRecordVerifyOutcome: status => recordSkydiveVerifyOutcome(agent.ctx, sessionId, status),
      ...pickDefined({
        actionSource: runtime.actionSource,
        callId: runtime.callId,
        fusedScreenshotMode: runtime.fusedScreenshotMode,
        awaitVerification: runtime.awaitVerification,
        beforeInput: runtime.beforeInput,
        onVerifyTrace: runtime.onVerifyTrace,
        getSpeedGear: runtime.getSpeedGear,
      }),
    })
    if (fastAttempt.kind === 'handled') {
      runtime.onFastHandled?.(fastAttempt.screenshotRef)
      return fastAttempt.receipt
    }
  }

  const runTransactional = () => executeTransactionalControlActionFlow({
    runtime, agent, raw, signal, skydive, sessionId, inferredTarget,
    preResolved, preliminary, prelimSteps, preliminaryTarget, initialControl, isHeld,
  })
  return runTransactional()
}
