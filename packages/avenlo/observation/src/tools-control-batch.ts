/**
 * Batch desktop control action orchestration (single-hop batch dispatch, per-step early-stop visual
 * probing, and dry-run batch handling) backing {@link executeControlActionFlow}.
 */
import { waitWithAbortSignal } from './backend.ts'
import {
  buildRedirectControlReceipt,
  runWithSoftRedirectGuard,
} from './in-flight-redirect.ts'
import { errorMessage, pickDefined } from './internal-utils.ts'
import {
  BATCH_STEP_VISUAL_CHANGE_THRESHOLD,
  compareBatchStepVisualProbes,
  DEFAULT_SKYDIVE_INTER_KEY_MS,
  resolveBatchInterKeyMs,
  shouldEnableBatchStopOnNoChange,
} from './skydive-fast-act.ts'
import { isExtendedBackend, runWithAbortSignal } from './tools-capture.ts'
import type { ControlDispatchContext, ControlExecutionRuntime } from './tools-control.ts'
import { assertControlAuthUnchanged, tryBringTargetToFront } from './tools-control-heal.ts'
import {
  buildCompletedStepReceipt,
  buildEscalationHint,
  buildStepDispatchOpts,
  executeDryRunBatchAction,
  extractEscalation,
  resolveStepForDispatch,
  runControlGuarded,
  shouldEmitPointerRipple,
} from './tools-fast-control.ts'
import {
  resolvePostActionDiagnosticHint,
  sampleActionBaseline,
  type ActionVerificationBaseline,
} from './tools-verify.ts'
import { ObservationError, toAbortedObservationError } from './types.ts'
import type {
  BatchFailedStep,
  BatchStepReceipt,
  ExtendedActionDispatchOptions,
  FastMousePoint,
  ObservationActionScalar,
  ObservationAtomicAction,
  ObservationControlReceipt,
  PostActionDiff,
} from './types.ts'
import { assertSignalNotAborted } from './ui-tree-utils.ts'

const FOREGROUND_RETRY_RE = /foreground|focus|not\s*active|occluded|unfocused|前台|聚焦|焦点/iu

/** Physical pointer/keyboard action kinds permitted in Skydive foreground control mode. */
export const PHYSICAL_SKYDIVE_ACTIONS: ReadonlySet<string> = new Set([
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

/** Shared control execution helpers injected from `tools-control.ts` into batch execution. */
export interface BatchControlHelpers {
  readonly isSoftRedirectAbort: (runtime: ControlExecutionRuntime, ctx: ControlDispatchContext) => boolean
  readonly assertCtxControlAuth: (
    runtime: ControlExecutionRuntime,
    ctx: ControlDispatchContext,
    message: string,
    cause?: unknown,
  ) => void
  readonly dispatchAtomicStep: (
    runtime: ControlExecutionRuntime,
    ctx: ControlDispatchContext,
    dispatched: ObservationAtomicAction,
    meta?: ExtendedActionDispatchOptions,
  ) => Promise<Readonly<Record<string, ObservationActionScalar>>>
  readonly visualProbeOptions: (ctx: ControlDispatchContext) => Record<string, unknown>
  readonly verifyDeliveredAction: (
    runtime: ControlExecutionRuntime,
    ctx: ControlDispatchContext,
    baseline: ActionVerificationBaseline,
    finalSample?: ActionVerificationBaseline,
  ) => Promise<PostActionDiff>
}

/** Execute a multi-step batch control action with single-hop or step-by-step early-stop verification. */
export async function executeBatchControlAction(
  runtime: ControlExecutionRuntime,
  ctx: ControlDispatchContext,
  steps: readonly ObservationAtomicAction[],
  preResolvedFirstBounds: { readonly x: number; readonly y: number; readonly w: number; readonly h: number } | undefined,
  helpers: BatchControlHelpers,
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
    { isSoftRedirect: () => helpers.isSoftRedirectAbort(runtime, ctx), buildReceipt: buildBatchRedirectReceipt },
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
          assertAuth: (msg) => { helpers.assertCtxControlAuth(runtime, ctx, msg) },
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
          assertAuth: (msg) => { helpers.assertCtxControlAuth(runtime, ctx, msg) },
        },
        async () => {
          const baseline = await sampleActionBaseline(
            backend,
            targetLabel,
            combinedSignal,
            {
              ...(batchRoiPoint === undefined ? {} : { roiPoint: batchRoiPoint }),
              ...helpers.visualProbeOptions(ctx),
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
            if (helpers.isSoftRedirectAbort(runtime, ctx)) return buildBatchRedirectReceipt()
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
            const probeOptions = { ...helpers.visualProbeOptions(ctx), ...pickDefined({ roiPoint: roiCenter }), skipUiaProbe: true }
            const distinctRoi = roiCenter?.x !== batchRoiPoint?.x || roiCenter?.y !== batchRoiPoint?.y
            let prevProbe = enableEarlyStop && distinctRoi
              ? await sampleActionBaseline(backend, targetLabel, combinedSignal, probeOptions)
              : baseline
            for (let idx = 0; idx < preparedSteps.length; idx += 1) {
              helpers.assertCtxControlAuth(runtime, ctx, `observation: 控制授权已在批量执行第 ${String(idx + 1)} 步前被撤销，已停止后续步骤`)
              const item = preparedSteps[idx]
              if (item === undefined) continue
              try {
                const stepDeliveryMode = item.meta?.deliveryMode ?? topDeliveryMode
                const forwardStepFromZoom = !item.resolved.remappedFromZoom && item.meta?.fromZoom === true
                const receipt = await helpers.dispatchAtomicStep(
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
                    helpers.assertCtxControlAuth(runtime, ctx, 'observation: 批量操作复核已取消，已停止后续步骤')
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
            : await helpers.verifyDeliveredAction(runtime, ctx, baseline, finalSample)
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
