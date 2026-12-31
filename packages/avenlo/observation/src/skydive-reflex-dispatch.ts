/**
 * Local zero-LLM Skydive reflex dispatch extracted from plugin wiring.
 * Handles directional/scroll/Esc keys (preserving control consent gating) and cold-start
 * strictly-unique `"打开/点击 X"` named targets (auto-granting `'control:screen'` under
 * Skydive zero-permission semantics while enforcing kernel panic/revoke/pause/off states).
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-reflex-dispatch
 */
import { randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ObservationCaptureStore } from './capture-store.ts'
import { classifyObservationRisk, type ObservationConsentManager } from './consent.ts'
import type { InFlightControlRedirector } from './in-flight-redirect.ts'
import type { ObservationUiRemote } from './remote.ts'
import type { SkydiveControlKernel } from './skydive-control-kernel.ts'
import { resolveFastActionHardBudgetMs } from './skydive-fast-input.ts'
import { runSkydiveNamedTarget } from './skydive-open-target.ts'
import { isSkydiveReadOnly, isSkydiveTurn } from './skydive-policy.ts'
import type { SkydiveThreePlaneRuntime } from './skydive-three-plane.ts'
import type { SkydiveTraceWriter } from './skydive-trace.ts'
import type {
  ObservationBackend,
  SkydiveReflexKeyRequest,
  SkydiveReflexKeyResult,
} from './types.ts'

const NAV_KEY_RE = /^(?:Arrow(?:Up|Down|Left|Right)|PageUp|PageDown|Home|End|Escape)$/u

/** Dependencies wiring {@link executeSkydiveReflexDispatch} into the observation plugin instance. */
export interface SkydiveReflexDispatchDeps {
  readonly findAgent: (sessionId: SessionId) => Agent | undefined
  readonly isLifetimeAborted: () => boolean
  readonly isSkydiveUnavailable: (sessionId: SessionId) => boolean
  readonly isDryRunDefault: () => boolean
  readonly hasActiveVoiceCall: (sessionId: SessionId) => boolean
  readonly resolveReflexTarget: (sessionId: SessionId) => string | undefined
  readonly resolveBackend: () => ObservationBackend
  readonly getCaptureStore: () => ObservationCaptureStore | undefined
  readonly getUiRemote: () => ObservationUiRemote | undefined
  readonly consent: ObservationConsentManager
  readonly kernel: SkydiveControlKernel
  readonly redirector: InFlightControlRedirector
  readonly threePlane: SkydiveThreePlaneRuntime
  readonly trace: SkydiveTraceWriter
  readonly beginExec: (sessionId: SessionId) => (() => void) | void
  readonly endExec?: (sessionId: SessionId) => void
}

/**
 * Dispatch a Skydive local voice reflex (`key`, `scroll`, or named `open`/`click`) without calling the main LLM.
 * Enforces `kernel.canExecute` (blocking `'off'`, `'revoked'`, and `'paused'`) across all kinds.
 */
export async function executeSkydiveReflexDispatch(
  deps: SkydiveReflexDispatchDeps,
  sid: SessionId,
  req: SkydiveReflexKeyRequest,
  callerSignal?: AbortSignal,
): Promise<SkydiveReflexKeyResult> {
  if (callerSignal?.aborted) return { handled: false, reason: 'control_stopped' }
  const agent = deps.findAgent(sid)
  if (!agent || deps.isLifetimeAborted() || deps.isSkydiveUnavailable(sid) || !deps.kernel.canExecute(sid)) {
    return { handled: false, reason: 'control_stopped' }
  }
  if (deps.isDryRunDefault() || isSkydiveReadOnly(agent)) {
    return { handled: false, reason: 'read_only' }
  }
  const isNavKey = req.kind === 'key' && typeof req.key === 'string' && NAV_KEY_RE.test(req.key)
  const isScroll = req.kind === 'scroll' && typeof req.deltaY === 'number'
    && Number.isInteger(req.deltaY) && req.deltaY !== 0 && Math.abs(req.deltaY) <= 10
  const isNamed = (req.kind === 'open' || req.kind === 'click') && typeof req.name === 'string' && req.name.trim().length > 0
  if ((!isNavKey && !isScroll && !isNamed) || process.platform !== 'win32') {
    return { handled: false, reason: 'requires_control_review' }
  }
  const target = deps.resolveReflexTarget(sid)
  if (!isNamed && !target) {
    const hasAny = deps.consent.activeTargets(sid, 'control').some(t => deps.consent.hasSessionGrant(sid, 'control', t))
    return { handled: false, reason: hasAny ? 'requires_control_review' : 'no_control_consent' }
  }
  if (deps.redirector.hasUnsettled(sid)) return { handled: false, reason: 'control_busy' }
  const uiRemote = deps.getUiRemote()
  const standalone = !isSkydiveTurn(agent) && !deps.hasActiveVoiceCall(sid)
  if (standalone || uiRemote?.getActiveTakeoverLease(sid).armed !== true) {
    uiRemote?.beginCoDriveSession(sid)
  }
  const releaseExec = deps.beginExec(sid)
  try {
    if (isNamed) {
      return await runSkydiveNamedTarget({
        threePlane: deps.threePlane,
        consent: deps.consent,
        resolveBackend: deps.resolveBackend,
        trace: deps.trace,
        getCaptureStore: deps.getCaptureStore,
        isPaused: id => deps.kernel.isPaused(id),
        beginPlan: id => deps.redirector.begin(id, 'plan'),
        subscribeInterrupt: (id, listener) => deps.kernel.subscribe((eventSid, snap) => {
          if (eventSid === id && snap.state !== 'idle' && snap.state !== 'executing') listener()
        }),
        waitTakeoverReady: async (id, sig) => {
          if (uiRemote === undefined) return true
          try { await uiRemote.waitCoDriveReady(id, sig); return true } catch { return false }
        },
      }, sid, req, callerSignal)
    }
    if (!target) return { handled: false, reason: 'no_control_consent' }
    const action = isScroll
      ? { kind: 'scroll' as const, deltaY: req.deltaY ?? 0, target }
      : { kind: 'press_key' as const, key: req.key ?? '', target }
    const classifyReflexRisk = () => {
      const fgWin = deps.getCaptureStore()?.getLastWindows(sid).find(w => w.isForeground === true)
      return classifyObservationRisk({
        tier: 'control',
        rawTarget: target,
        actionKind: action.kind,
        ...(fgWin?.title ? { windowTitle: fgWin.title } : {}),
        ...(fgWin?.processName ? { processName: fgWin.processName } : {}),
      }).rule.tier
    }
    const initialRiskTier = classifyReflexRisk()
    if (initialRiskTier !== 'R0' && initialRiskTier !== 'R1') {
      return { handled: false, reason: 'r2_requires_transactional' }
    }
    const prepPlan = deps.redirector.begin(sid, 'plan')
    const prepSignal = AbortSignal.any([
      deps.consent.getControlSignal(sid),
      prepPlan.signal,
      ...(callerSignal ? [callerSignal] : []),
    ])
    const isPrepAborted = (): boolean => prepSignal.aborted
    let cap: ReturnType<typeof deps.threePlane.capabilities.get>
    try {
      if (uiRemote !== undefined && !uiRemote.getActiveTakeoverLease(sid).armed) {
        try {
          await uiRemote.waitCoDriveReady(sid, prepSignal)
        } catch {
          return { handled: false, reason: isPrepAborted() ? 'control_stopped' : 'lease_not_armed' }
        }
      }
      if (isPrepAborted() || !deps.kernel.canExecute(sid)) {
        return { handled: false, reason: 'control_stopped' }
      }
      const curGen = deps.getCaptureStore()?.perceptionGeneration(sid)
      cap = deps.threePlane.capabilities.get(sid)
      if (
        !cap
        || cap.targetLabel !== target
        || !deps.threePlane.capabilities.validateSync({
          sessionId: sid,
          capability: cap,
          leaseId: cap.leaseId,
          actionKind: action.kind,
          targetIdentity: cap.target,
          perceptionGeneration: curGen ?? cap.perceptionGeneration,
          securityGeneration: cap.securityGeneration,
        }).ok
      ) {
        cap = deps.threePlane.capabilities.prepare(sid, { targetLabel: target })
        if (!cap || !cap.allowedFastActions.includes(action.kind)) {
          const point = await deps.threePlane.capabilities.preparePointVerified(
            sid, { targetLabel: target, actionKind: action.kind }, prepSignal,
          )
          if (!point.ok) return { handled: false, reason: isPrepAborted() ? 'control_stopped' : point.reason }
          cap = point.capability
        }
      }
      if (isPrepAborted() || !deps.kernel.canExecute(sid)) {
        return { handled: false, reason: 'control_stopped' }
      }
    } finally {
      prepPlan.done()
    }
    const riskTier = classifyReflexRisk()
    if (riskTier !== 'R0' && riskTier !== 'R1') {
      return { handled: false, reason: 'r2_requires_transactional' }
    }
    const budgetMs = resolveFastActionHardBudgetMs(action.kind)
    const res = await deps.threePlane.fastInput.dispatchFast({
      requestId: randomUUID(), sessionId: sid, leaseId: cap.leaseId, targetLabel: target,
      targetIdentity: cap.target, perceptionGeneration: cap.perceptionGeneration,
      securityGeneration: cap.securityGeneration, action, riskTier,
      deadlineAt: performance.now() + budgetMs, source: 'voice-reflex', requiresVerification: false,
    }, cap, callerSignal ? { callerSignal } : undefined)
    if (res.status === 'input_ack') {
      const traceId = req.traceId ?? deps.trace.getActiveTraceId(sid)
      if (traceId) {
        const dur = res.timings.native_input_ack_at !== undefined && res.timings.native_dispatch_start_at !== undefined
          ? Math.max(0, Math.round((res.timings.native_input_ack_at - res.timings.native_dispatch_start_at) * 100) / 100)
          : undefined
        deps.trace.write({
          traceId, sessionId: sid, stage: 'input_ack', route: 'local_reflex', action: action.kind,
          ts: Date.now(), ...(dur === undefined ? {} : { durationMs: dur }),
        })
      }
      return { handled: true, fastKeyboard: res.fastKeyboard === true }
    }
    if (res.status === 'fast_path_unavailable') return { handled: false, reason: res.reason }
    if (res.reason === 'control_stopped') return { handled: false, reason: 'control_stopped' }
    return { handled: false, reason: 'unconfirmed_input' }
  } finally {
    if (typeof releaseExec === 'function') releaseExec()
    else deps.endExec?.(sid)
    if (standalone && !isSkydiveTurn(agent) && !deps.redirector.isInFlight(sid)) {
      deps.getUiRemote()?.endCoDriveSession(sid)
    }
  }
}
