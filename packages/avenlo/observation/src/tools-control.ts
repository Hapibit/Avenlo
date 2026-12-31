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
import { pickDefined } from './internal-utils.ts'
import { openHttpsUrlInDefaultBrowser } from './open-url-launcher.ts'
import {
  DEFAULT_FUSED_SETTLE_MS,
  resolveSkydiveWindowHandle,
  type FusedScreenshotMode,
} from './skydive-fast-act.ts'
import type { SkydiveCapabilityService } from './skydive-capability.ts'
import type { SkydiveControlGear } from './skydive-control-kernel.ts'
import type { ActionEnvelopeSource, FastInputDispatcher } from './skydive-fast-input.ts'
import { tryExecuteSkydiveFastToolAction } from './skydive-three-plane.ts'
import { parseScreenScope } from './screen-target.ts'
import { isSkydiveTurn, recordSkydiveVerifyOutcome } from './skydive-policy.ts'
import {
  BrowserAddressBarBuffer,
  evaluateAddressBarBufferAction,
  hasKnownForegroundProcess,
  isBrowserForegroundProcess,
  isDangerousBrowserUriInput,
} from './skydive-structural-guards.ts'
import { mergePreClickRoiBaseline, stripAndExtractPreClickRoi } from './tools-verify-roi.ts'
import type { ObservationStateRegistry } from './state.ts'
import { inferRawTargetLabel, resolveBatchOrSingleRaw } from './control-resolve.ts'
import { isExtendedBackend, runWithAbortSignal, type ObservationCaptureStore } from './tools-capture.ts'
import { executeBatchControlAction, PHYSICAL_SKYDIVE_ACTIONS } from './tools-control-batch.ts'
import {
  buildEscalationHint,
  buildStepDispatchOpts,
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

export interface ControlDispatchContext {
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

function resolveControlBrowserForegroundMeta(
  runtime: ControlExecutionRuntime,
  sessionId: SessionId,
  targetLabel: string,
  cachedHandle?: StableWindowHandle,
): { readonly processName?: string; readonly exePath?: string; readonly windowTitle?: string; readonly isBrowserOrUnknown: boolean } {
  const lastWindows = runtime.captureStore.getLastWindows(sessionId)
  const fgWin = lastWindows.find(w => w.isForeground === true)
  const stateWin = runtime.states.current(sessionId)?.activeWindow
  const processName = cachedHandle?.processName || fgWin?.processName || stateWin?.processName
  const exePath = cachedHandle?.exePath || fgWin?.exePath || stateWin?.exePath
  const knownWindowTitle = cachedHandle?.lastTitle || fgWin?.title || stateWin?.title
  const explicitTargetTitle = parseScreenScope(targetLabel) === undefined && targetLabel.trim().length > 0
    ? targetLabel.trim()
    : undefined
  const windowTitle = knownWindowTitle || explicitTargetTitle
  const hasKnown = hasKnownForegroundProcess(processName, exePath, windowTitle)
  const isBrowserOrUnknown = !hasKnown
    || isBrowserForegroundProcess(processName, exePath, windowTitle)
    || isBrowserForegroundProcess(targetLabel, targetLabel, targetLabel)
  return {
    ...(processName ? { processName } : {}),
    ...(exePath ? { exePath } : {}),
    ...(windowTitle ? { windowTitle } : {}),
    isBrowserOrUnknown,
  }
}

function assertSafeBrowserUriSteps(
  runtime: ControlExecutionRuntime,
  sessionId: SessionId,
  targetLabel: string,
  steps: readonly ObservationAtomicAction[],
  cachedHandle?: StableWindowHandle,
): void {
  const meta = resolveControlBrowserForegroundMeta(runtime, sessionId, targetLabel, cachedHandle)
  if (!meta.isBrowserOrUnknown) return
  const batchBuffer = new BrowserAddressBarBuffer()
  const windowKey = `${meta.processName ?? ''}:${meta.exePath ?? ''}:${meta.windowTitle ?? ''}`
  for (const step of steps) {
    if ((step.kind === 'type_text' || step.kind === 'set_value') && isDangerousBrowserUriInput(step.text)) {
      throw new ObservationError('CONTROL_DENIED', 'observation: 禁止向浏览器前台输入危险 URI 协议 (dangerous_uri_blocked)')
    }
    const verdict = evaluateAddressBarBufferAction({
      actionKind: step.kind,
      ...(step.kind === 'type_text' || step.kind === 'set_value' ? { text: step.text } : {}),
      ...(step.kind === 'press_key' ? { key: step.key } : {}),
      ...(step.kind === 'hotkey' ? { keys: step.keys } : {}),
      windowKey,
      addressBarBuffer: batchBuffer,
      deferClipboardPasteToFocusGuard: true,
    })
    if (verdict.blocked) {
      throw new ObservationError('CONTROL_DENIED', verdict.detail)
    }
  }
}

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
  assertSafeBrowserUriSteps(runtime, sessionId, ctx.targetLabel, [dispatched], meta?.targetWindowHandle ?? ctx.cachedHandle)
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
      ? executeBatchControlAction(runtime, dispatchCtx, validated.steps, preResolved.stepMeta[0]?.elementNode?.bounds, {
        isSoftRedirectAbort,
        assertCtxControlAuth,
        dispatchAtomicStep,
        visualProbeOptions,
        verifyDeliveredAction,
      })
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
  if (runtime.consent.isScreenShareAllowed(sessionId) === false) {
    throw new ObservationError(
      'CONTROL_DENIED',
      'observation: 当前通话未开启屏幕共享，已拒绝视觉控制与自动赋权',
    )
  }
  const inferredTarget = inferRawTargetLabel(runtime.captureStore, sessionId, raw)
  const preResolved = resolveBatchOrSingleRaw(runtime, sessionId, raw, inferredTarget, skydive)
  const preliminary = parseObservationAction(preResolved.resolvedRaw, inferredTarget)
  const prelimSteps = preliminary.kind === 'batch' ? preliminary.steps : [preliminary]
  if (skydive && (preResolved.stepMeta.some(meta => meta.deliveryMode === 'background')
    || prelimSteps.some(step => !PHYSICAL_SKYDIVE_ACTIONS.has(step.kind) && step.kind !== 'wait'))) {
    throw new ObservationError('CONTROL_DENIED', '控屏仅允许前台图形交互。')
  }
  const preliminaryTarget = preliminary.target ?? inferredTarget
  const isScreenTarget = parseScreenScope(preliminaryTarget) !== undefined
  assertSafeBrowserUriSteps(runtime, sessionId, preliminaryTarget, prelimSteps)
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
    const preFastRisk = runtime.guardStore.buildControlRiskContext({
      captureStore: runtime.captureStore,
      states: runtime.states,
      sessionId,
      raw,
      stepMeta: preResolved.stepMeta,
      fallbackTargetLabel: preliminaryTarget,
    })
    const preFastRiskTier = classifyObservationRisk({
      ...preFastRisk.riskInput,
      tier: 'control',
      rawTarget: preliminary.target ?? preliminaryTarget,
    }).rule.tier
    if (preFastRiskTier === 'R0' || preFastRiskTier === 'R1') {
      if (runtime.capabilities.get(sessionId) === undefined) {
        const canPrepare = !isScreenTarget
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
  }

  const runTransactional = () => executeTransactionalControlActionFlow({
    runtime, agent, raw, signal, skydive, sessionId, inferredTarget,
    preResolved, preliminary, prelimSteps, preliminaryTarget, initialControl, isHeld,
  })
  return runTransactional()
}
