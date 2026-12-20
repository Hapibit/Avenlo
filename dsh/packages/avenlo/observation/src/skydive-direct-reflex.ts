/**
 * Ultra-low-latency Skydive direct execution engine:
 * 1. Tier-1 `< 50 ms` zero-LLM named UIA/OCR button click (`dispatchDirectNamedTargetClick`).
 * 2. Tier-2 `~300–500 ms` single-brain WebRTC H.264 Omni fast action (`dispatchOmniFastAction`)
 *    with precision interactive UIA/OCR center-snapping, click-through coach annotations, and instant Win32 mouse.
 * 3. Tier-3 `0 ms` fresh verified frame reuse lives in `./frame-snapshot.ts` (`getFreshStandardFrame`).
 * All paths strictly preserve Tier-2 consent, password protection, R2 confirmation boundaries,
 * and Win32 `skydivePointer` command-surface guards.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-direct-reflex
 */
import { randomUUID } from 'node:crypto'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { alignedOcrLinesForGeometry, norm1000ToPixel } from './capture-geometry-utils.ts'
import type { ObservationCaptureStore } from './capture-store.ts'
import { normalizeObservationTarget, type ObservationConsentManager } from './consent.ts'
import type { InFlightControlRedirector } from './in-flight-redirect.ts'
import { pickDefined, clampInt } from './internal-utils.ts'
import { sampleActionBaseline, type ActionVerificationBaseline } from './tools-verify-roi.ts'
import { parseScreenScope } from './screen-target.ts'
import { buildAnnotationCoDriveEvent } from './skydive-annotations.ts'
import type { SkydiveCapabilityService } from './skydive-capability.ts'
import {
  FAST_PATH_HARD_DEADLINE_MS,
  type ActionEnvelopeSource,
  type FastInputDispatcher,
} from './skydive-fast-input.ts'
import { executeLegacyForegroundAction } from './skydive-legacy-foreground.ts'
import {
  isCommandSurfaceTarget,
  isRiskyControlTarget,
  resolveUniqueNamedTarget,
  snapNormPointToUiTarget,
} from './skydive-target-snap.ts'
import type {
  CaptureGeometry,
  CoDriveEvent,
  FastMousePoint,
  ObservationAction,
  ObservationBackend,
  OcrTextLine,
  UiElementNode,
} from './types.ts'
import type {
  SkydiveDirectActionResult,
  SkydiveOmniDispatchOptions,
  SkydiveOmniFastActionRequest,
  SkydiveReflexTargetRequest,
  SkydiveSpeculativeHoverRequest,
  SkydiveSpeculativeHoverResult,
} from './types-skydive-direct.ts'
import {
  assertWindowScopedHotkeyAllowed,
  normalizeHotkeyVirtualKeys,
  normalizeSinglePressKey,
  reportObservationUnexpectedFallback,
  sanitizeUiText,
  waitWithAbortSignal,
} from './ui-tree-utils.ts'

import {
  mirrorInspectedWindowToCaptureStore,
  prewarmDirectSkydivePerception,
  resolveActiveReflexTarget,
  SkydiveSpeculativeHoverStore,
  SPECULATIVE_DEDUP_RADIUS_PX,
  SPECULATIVE_TICKET_TTL_MS,
  type SkydiveSpeculativeHoverTicket,
} from './skydive-direct-prewarm.ts'

export {
  mirrorInspectedWindowToCaptureStore,
  prewarmDirectSkydivePerception,
  resolveActiveReflexTarget,
  resolveUniqueNamedTarget,
  SkydiveSpeculativeHoverStore,
  snapNormPointToUiTarget,
  type SkydiveSpeculativeHoverTicket,
}
export type {
  SkydiveDirectActionResult,
  SkydiveOmniDispatchOptions,
  SkydiveOmniFastActionRequest,
  SkydiveReflexTargetRequest,
  SkydiveSpeculativeHoverRequest,
  SkydiveSpeculativeHoverResult,
}

/** Dependencies wiring direct Skydive execution into the observation host runtime. */
export interface SkydiveDirectReflexDeps {
  readonly consent: Pick<ObservationConsentManager, 'activeTargets' | 'getControlSignal' | 'hasSessionGrant' | 'isSkydiveAutoSuppressed'>
  readonly captureStore: ObservationCaptureStore
  readonly resolveBackend: () => ObservationBackend
  readonly redirector: Pick<InFlightControlRedirector, 'begin' | 'isInFlight'> & {
    readonly hasUnsettled?: (sessionId: string) => boolean
    readonly hasUnsettledInput?: (sessionId: string) => boolean
  }
  readonly isHeld: (sessionId: SessionId) => boolean
  readonly isUnavailable: (sessionId: SessionId) => boolean
  readonly snapLiveVision: (sessionId: SessionId) => void
  readonly publishCoDrive?: (event: CoDriveEvent) => void
  readonly waitCoDriveReady?: (sessionId: SessionId, signal: AbortSignal) => Promise<void>
  readonly capabilities?: SkydiveCapabilityService
  readonly fastInput?: FastInputDispatcher
  readonly speculativeStore?: SkydiveSpeculativeHoverStore
  readonly platform?: NodeJS.Platform
  readonly now?: () => number
  /** Optional live screen-bounds resolver overriding Win32 `GetSystemMetrics` in deterministic tests. */
  readonly getScreenBounds?: (target: string) => {
    readonly left: number
    readonly top: number
    readonly width: number
    readonly height: number
  } | undefined
}

const MAX_DIRECT_CACHE_AGE_MS = 30_000
function resolveProjectionBounds(
  geometry: CaptureGeometry | undefined,
  deps: SkydiveDirectReflexDeps,
  target: string,
): { readonly left: number; readonly top: number; readonly width: number; readonly height: number } {
  if (geometry !== undefined && geometry.cropWidth > 0 && geometry.cropHeight > 0) {
    return {
      left: geometry.captureLeft,
      top: geometry.captureTop,
      width: geometry.cropWidth,
      height: geometry.cropHeight,
    }
  }
  const custom = deps.getScreenBounds?.(target)
  if (
    custom !== undefined
    && Number.isFinite(custom.left)
    && Number.isFinite(custom.top)
    && Number.isFinite(custom.width) && custom.width > 0
    && Number.isFinite(custom.height) && custom.height > 0
  ) {
    return {
      left: Math.trunc(custom.left),
      top: Math.trunc(custom.top),
      width: Math.trunc(custom.width),
      height: Math.trunc(custom.height),
    }
  }
  return { left: 0, top: 0, width: 1920, height: 1080 }
}

async function awaitBoundedVerification<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<T | undefined> {
  if (signal.aborted || timeoutMs <= 0) return undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => { resolve(undefined) }, timeoutMs)
        timer.unref()
        onAbort = () => { resolve(undefined) }
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } catch {
    return undefined
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

async function runVerifiedForegroundAction(
  deps: SkydiveDirectReflexDeps,
  sessionId: SessionId,
  target: string,
  action: ObservationAction,
  expectedPerformed: string,
  extra: {
    readonly point?: FastMousePoint
    readonly snappedTo?: string
    readonly source?: ActionEnvelopeSource
    readonly awaitObservationMs?: number
  } = {},
): Promise<SkydiveDirectActionResult> {
  if (deps.fastInput !== undefined && deps.capabilities !== undefined && action.kind !== 'batch') {
    let cap = deps.capabilities.get(sessionId)
    const currentPerceptionGen = deps.captureStore.perceptionGeneration(sessionId)
    if (parseScreenScope(target) !== undefined && (cap === undefined || cap.perceptionGeneration !== currentPerceptionGen)) {
      cap = deps.capabilities.prepare(sessionId, { targetLabel: target, requireSecurityCoverage: false })
    }
    if (cap === undefined) {
      return { handled: false, delegate: true, reason: 'capability_missing', inputDelivered: false }
    }
    const requestedKey = normalizeObservationTarget(target).key
    if (requestedKey !== cap.targetKey && parseScreenScope(cap.targetLabel) === undefined) {
      return { handled: false, delegate: true, reason: 'stale_target', inputDelivered: false }
    }
    const lastShot = deps.captureStore.getLastScreenshot(sessionId)
    const fgWin = lastShot === undefined
      ? deps.captureStore.getLastWindows(sessionId).find(w => w.isForeground === true)
      : undefined
    const fgProc = fgWin?.processName ? sanitizeUiText(fgWin.processName, 80) : ''
    const fgTitle = fgWin?.title ? sanitizeUiText(fgWin.title, 120) : ''
    const cachedActiveWindow = fgProc && fgTitle ? `[${fgProc}] ${fgTitle}` : (fgTitle || fgProc || undefined)
    const controlSignal = deps.consent.getControlSignal(sessionId)
    const wantObservation = extra.awaitObservationMs !== undefined && extra.awaitObservationMs > 0
    const nowMs = (deps.now ?? Date.now)()
    const reusedBaseline = deps.speculativeStore !== undefined
      ? await deps.speculativeStore.consumeMatchingBaseline({
        sessionId,
        targetKey: requestedKey,
        point: extra.point,
        currentGeometry: deps.captureStore.getGeometry(sessionId, requestedKey),
        perceptionGeneration: currentPerceptionGen,
        nowMs,
      })
      : undefined
    const sampledBaseline = reusedBaseline ?? (wantObservation
      ? await sampleActionBaseline(deps.resolveBackend(), target, controlSignal, {
        ...(extra.point ? { roiPoint: extra.point } : {}),
        skipUiaProbe: false,
      })
      : undefined)
    const activeWindow = sampledBaseline?.activeWindow ?? cachedActiveWindow
    const baseline: ActionVerificationBaseline | undefined = sampledBaseline !== undefined
      ? { ...sampledBaseline, ...(activeWindow ? { activeWindow } : {}) }
      : (activeWindow ? { activeWindow } : undefined)
    const isRealtimeStreamSource = extra.source === 'omni'
    const fusedScreenshotMode = isRealtimeStreamSource ? undefined : (lastShot?.fused?.mode ?? 'cruise')
    const deadlineAt = performance.now() + FAST_PATH_HARD_DEADLINE_MS
    const res = await deps.fastInput.dispatchFast({
      requestId: randomUUID(),
      sessionId,
      leaseId: cap.leaseId,
      targetLabel: target,
      targetIdentity: cap.target,
      perceptionGeneration: cap.perceptionGeneration,
      securityGeneration: cap.securityGeneration,
      action,
      riskTier: action.kind === 'scroll' || action.kind === 'hover' ? 'R0' : 'R1',
      deadlineAt,
      source: extra.source ?? 'voice-reflex',
      requiresVerification: true,
      mouseSpeed: 'instant',
    }, cap, {
      ...pickDefined({ baseline }),
      ...(fusedScreenshotMode === undefined ? {} : { fusedScreenshotMode, matchPriorDimension: true }),
      skipUiaProbe: wantObservation ? false : baseline === undefined,
      ...(parseScreenScope(target) !== undefined ? { requireSecurityCoverage: false } : {}),
    })
    if (res.status === 'input_ack') {
      const observedCursor = res.observedCursorX !== undefined && res.observedCursorY !== undefined
        ? { x: res.observedCursorX, y: res.observedCursorY }
        : undefined
      let observationFields: Pick<
        SkydiveDirectActionResult,
        'uiChanged' | 'verificationSource' | 'activeWindow' | 'focusChanged'
      > = {}
      if (wantObservation && res.verificationPromise !== undefined) {
        const outcome = await awaitBoundedVerification(
          res.verificationPromise,
          extra.awaitObservationMs,
          controlSignal,
        )
        if (outcome?.status === 'verified') {
          const activeAfter = outcome.activeWindowAfter
          const focusChanged = activeWindow !== undefined && activeAfter !== undefined
            ? activeAfter !== activeWindow
            : undefined
          observationFields = {
            uiChanged: outcome.changed,
            verificationSource: outcome.verificationSource,
            ...(activeAfter === undefined ? {} : { activeWindow: activeAfter }),
            ...(focusChanged === undefined ? {} : { focusChanged }),
          }
        } else {
          const backend = deps.resolveBackend()
          if (backend.senseForeground !== undefined && !controlSignal.aborted) {
            try {
              const fg = await backend.senseForeground(controlSignal)
              if (fg) {
                const p = fg.processName ? sanitizeUiText(fg.processName, 80) : ''
                const t = fg.title ? sanitizeUiText(fg.title, 120) : ''
                const activeAfter = p && t ? `[${p}] ${t}` : (t || p || undefined)
                const focusChanged = activeWindow !== undefined && activeAfter !== undefined
                  ? activeAfter !== activeWindow
                  : undefined
                observationFields = {
                  ...(activeAfter === undefined ? {} : { activeWindow: activeAfter }),
                  ...(focusChanged === undefined ? {} : { focusChanged }),
                }
              }
            } catch (error: unknown) {
              reportObservationUnexpectedFallback('Skydive foreground readback', error, 'process')
            }
          }
        }
      }
      return {
        handled: true,
        delegate: false,
        inputDelivered: true,
        performed: res.performed,
        ...(extra.point ? { point: extra.point } : {}),
        ...(extra.snappedTo ? { snappedTo: extra.snappedTo } : {}),
        ...(observedCursor ? { observedCursor } : {}),
        ...observationFields,
      }
    }
    if (res.status === 'fast_path_unavailable') {
      return { handled: false, delegate: true, reason: res.reason, inputDelivered: false }
    }
    return { handled: false, delegate: false, reason: res.reason, inputDelivered: false }
  }
  const legacy = await executeLegacyForegroundAction({
    resolveBackend: deps.resolveBackend,
    consent: deps.consent,
    redirector: deps.redirector,
    captureStore: deps.captureStore,
    sessionId, target, action, expectedPerformed,
    isHeld: deps.isHeld, isUnavailable: deps.isUnavailable, snapLiveVision: deps.snapLiveVision,
    waitCoDriveReady: deps.waitCoDriveReady, publishCoDrive: deps.publishCoDrive, platform: deps.platform,
    mouseSpeed: 'instant', invalidateOcr: true, publishConfirmedPointer: true,
  })
  if (!legacy.ok) return { handled: false, delegate: false, reason: legacy.reason, inputDelivered: false }
  return {
    handled: true, delegate: false, inputDelivered: true, performed: expectedPerformed,
    ...(extra.point ? { point: extra.point } : {}),
    ...(extra.snappedTo ? { snappedTo: extra.snappedTo } : {}),
  }
}

function readCachedPerception(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  target: string,
  nowMs: number,
): {
  readonly geometry: CaptureGeometry
  readonly projectionGeometry?: CaptureGeometry
  readonly uiElements?: Iterable<UiElementNode>
  readonly ocrLines?: readonly OcrTextLine[]
  readonly windowTitle?: string
  readonly processName?: string
} | undefined {
  const targetKey = normalizeObservationTarget(target).key
  const geometry = captureStore.getGeometry(sessionId, targetKey)
  if (!geometry) return undefined
  const age = nowMs - Date.parse(geometry.capturedAt)
  if (!Number.isFinite(age) || age < 0 || age > MAX_DIRECT_CACHE_AGE_MS) return undefined
  const screenGeometry = parseScreenScope(target) === undefined ? captureStore.getGeometry(sessionId, 'screen') : undefined
  const cachedUi = captureStore.getUiTree(sessionId)
  const lastShot = captureStore.getLastScreenshot(sessionId)
  const uiElements = cachedUi?.targetKey === targetKey && cachedUi.elementsById.size > 0
    ? cachedUi.elementsById.values()
    : undefined
  const ocrLines = lastShot?.targetKey === targetKey
    ? alignedOcrLinesForGeometry(lastShot.localOcr, lastShot.geometry, geometry)
    : undefined
  const cachedWindows = captureStore.getLastWindows(sessionId)
  const matchedWindow = cachedUi?.targetKey === targetKey && cachedUi.windowIdentity
    ? cachedUi.windowIdentity
    : (geometry.hwnd !== undefined ? cachedWindows.find(w => w.windowId === String(geometry.hwnd)) : undefined)
      ?? (geometry.pid !== undefined ? cachedWindows.find(w => w.id === geometry.pid) : undefined)
  return {
    geometry,
    ...(screenGeometry && screenGeometry.cropWidth > 0 && screenGeometry.cropHeight > 0 ? { projectionGeometry: screenGeometry } : {}),
    ...(uiElements ? { uiElements } : {}),
    ...(ocrLines ? { ocrLines } : {}),
    ...(matchedWindow?.title ? { windowTitle: matchedWindow.title } : {}),
    ...(matchedWindow?.processName ? { processName: matchedWindow.processName } : {}),
  }
}

/**
 * Tier-1 `< 50 ms` zero-LLM click against an already-consented foreground window using cached Windows UIA/OCR.
 * Returns `{ delegate: true }` strictly when no input was dispatched so callers fall back seamlessly.
 */
export async function dispatchDirectNamedTargetClick(
  deps: SkydiveDirectReflexDeps,
  sessionId: SessionId,
  request: SkydiveReflexTargetRequest,
): Promise<SkydiveDirectActionResult> {
  if (deps.isHeld(sessionId) || deps.isUnavailable(sessionId)) {
    return { handled: false, delegate: false, reason: 'control_stopped' }
  }
  const activeTarget = resolveActiveReflexTarget(deps.consent, deps.captureStore, sessionId)
  if (!activeTarget.ok) {
    return { handled: false, delegate: true, reason: activeTarget.reason }
  }
  const target = activeTarget.target
  if ((deps.platform ?? process.platform) !== 'win32') {
    return { handled: false, delegate: true, reason: 'requires_control_review' }
  }
  if (deps.redirector.hasUnsettledInput?.(sessionId)
    ?? deps.redirector.hasUnsettled?.(sessionId)
    ?? deps.redirector.isInFlight(sessionId)) {
    return { handled: false, delegate: false, reason: 'control_busy' }
  }
  const perception = readCachedPerception(deps.captureStore, sessionId, target, (deps.now ?? Date.now)())
  if (!perception || (!perception.uiElements && !perception.ocrLines)) {
    return { handled: false, delegate: true, reason: 'stale_cache' }
  }
  if (isCommandSurfaceTarget(target, perception.windowTitle, perception.processName)) {
    return { handled: false, delegate: false, reason: 'blocked_command_surface' }
  }
  const resolved = resolveUniqueNamedTarget({
    targetLabel: request.targetLabel,
    rawTarget: target,
    geometry: perception.geometry,
    allowR2: false,
    scopeConsented: true,
    ...(perception.uiElements ? { uiElements: perception.uiElements } : {}),
    ...(perception.ocrLines ? { ocrLines: perception.ocrLines } : {}),
    ...(perception.windowTitle ? { windowTitle: perception.windowTitle } : {}),
    ...(perception.processName ? { processName: perception.processName } : {}),
  })
  if (!resolved.ok) {
    return { handled: false, delegate: true, reason: resolved.reason }
  }
  const action: ObservationAction = request.doubleClick === true
    ? { kind: 'double_click', target, x: resolved.point.x, y: resolved.point.y, button: 'left', coordinateSpace: 'screen' }
    : { kind: 'click', target, x: resolved.point.x, y: resolved.point.y, button: request.button ?? 'left', coordinateSpace: 'screen' }
  return runVerifiedForegroundAction(deps, sessionId, target, action, action.kind, {
    point: resolved.point,
    snappedTo: resolved.label,
    source: 'voice-reflex',
  })
}

/**
 * Evaluate a streaming partial-ASR target candidate strictly in read-only mode:
 * glides Ghost Spotlight in `dry_run` mode (zero `WM_INPUT` takeover, zero OS clicks/cursor moves)
 * and pre-samples the `128x128` ROI baseline for `0 ms` reuse when final confirmation lands.
 */
export async function speculateDirectNamedTarget(
  deps: SkydiveDirectReflexDeps,
  sessionId: SessionId,
  request: SkydiveSpeculativeHoverRequest,
): Promise<SkydiveSpeculativeHoverResult> {
  if (deps.isHeld(sessionId) || deps.isUnavailable(sessionId)) {
    return { armed: false, reason: 'control_stopped' }
  }
  if ((deps.platform ?? process.platform) !== 'win32') {
    return { armed: false, reason: 'unsupported_platform' }
  }
  if (deps.redirector.hasUnsettledInput?.(sessionId)
    ?? deps.redirector.hasUnsettled?.(sessionId)
    ?? deps.redirector.isInFlight(sessionId)) {
    return { armed: false, reason: 'control_busy' }
  }
  const activeTarget = resolveActiveReflexTarget(deps.consent, deps.captureStore, sessionId)
  if (!activeTarget.ok) return { armed: false, reason: activeTarget.reason }
  const target = activeTarget.target
  const targetKey = normalizeObservationTarget(target).key
  const nowMs = (deps.now ?? Date.now)()
  const perception = readCachedPerception(deps.captureStore, sessionId, target, nowMs)
  if (!perception || (!perception.uiElements && !perception.ocrLines)) {
    return { armed: false, reason: 'stale_cache' }
  }
  if (isCommandSurfaceTarget(target, perception.windowTitle, perception.processName)) {
    return { armed: false, reason: 'blocked_command_surface' }
  }
  const resolved = resolveUniqueNamedTarget({
    targetLabel: request.targetLabel,
    rawTarget: target,
    geometry: perception.geometry,
    allowR2: false,
    scopeConsented: true,
    ...(perception.uiElements ? { uiElements: perception.uiElements } : {}),
    ...(perception.ocrLines ? { ocrLines: perception.ocrLines } : {}),
    ...(perception.windowTitle ? { windowTitle: perception.windowTitle } : {}),
    ...(perception.processName ? { processName: perception.processName } : {}),
  })
  if (!resolved.ok) {
    return { armed: false, reason: resolved.reason }
  }
  const perceptionGeneration = deps.captureStore.perceptionGeneration(sessionId)
  const existing = deps.speculativeStore?.peek(sessionId)
  if (
    existing !== undefined
    && existing.targetKey === targetKey
    && existing.perceptionGeneration === perceptionGeneration
    && existing.resolvedLabel === resolved.label
    && nowMs - existing.armedAtMs <= SPECULATIVE_TICKET_TTL_MS
    && Math.hypot(existing.point.x - resolved.point.x, existing.point.y - resolved.point.y) <= SPECULATIVE_DEDUP_RADIUS_PX
  ) {
    return { armed: true, deduplicated: true, label: resolved.label, point: resolved.point }
  }
  deps.publishCoDrive?.({
    active: true,
    sessionId,
    phase: 'spotlight',
    point: resolved.point,
    targetRect: resolved.bounds,
    mode: 'dry_run',
    ripple: false,
    label: resolved.label,
  })
  const controlSignal = deps.consent.getControlSignal(sessionId)
  const ticketRef: { current?: SkydiveSpeculativeHoverTicket } = {}
  const baselinePromise = sampleActionBaseline(deps.resolveBackend(), target, controlSignal, {
    roiPoint: resolved.point,
    skipUiaProbe: false,
  }).then((sampled) => {
    if (ticketRef.current !== undefined) ticketRef.current.baseline = sampled
    return sampled
  }).catch((error: unknown) => {
    if (!controlSignal.aborted) {
      reportObservationUnexpectedFallback('skydive speculative baseline sampling failed', error)
    }
    return undefined
  })
  const ticket: SkydiveSpeculativeHoverTicket = {
    utteranceId: request.utteranceId,
    targetKey,
    resolvedLabel: resolved.label,
    point: resolved.point,
    bounds: resolved.bounds,
    geometry: perception.geometry,
    perceptionGeneration,
    armedAtMs: nowMs,
    baselinePromise,
  }
  ticketRef.current = ticket
  deps.speculativeStore?.set(sessionId, ticket)
  await baselinePromise
  return { armed: true, label: resolved.label, point: resolved.point }
}

const hasCtrl = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 0x20 || s.charCodeAt(i) === 0x7f) return true
  return false
}
const isNormCoord = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1000

/**
 * Tier-2 single-brain fast action directly executed from a live H.264/WebRTC model tool call
 * (`skydive_fast_action`) with precision interactive UIA/OCR center-snapping and instant Win32 execution.
 */
export async function dispatchOmniFastAction(
  deps: SkydiveDirectReflexDeps,
  sessionId: SessionId,
  request: SkydiveOmniFastActionRequest,
  options: SkydiveOmniDispatchOptions = {},
): Promise<SkydiveDirectActionResult> {
  const awaitObservationMs = options.awaitObservation ? (options.observationTimeoutMs ?? 450) : undefined
  const obsExtra = awaitObservationMs !== undefined ? { awaitObservationMs } : {}
  if (deps.isUnavailable(sessionId)) return { handled: false, delegate: false, reason: 'control_stopped' }

  if (request.action === 'annotate') {
    if (!isNormCoord(request.x) || !isNormCoord(request.y)
      || (request.fromX !== undefined && !isNormCoord(request.fromX))
      || (request.fromY !== undefined && !isNormCoord(request.fromY))) {
      return { handled: false, delegate: true, reason: 'invalid_coordinates' }
    }
    const target = deps.consent.activeTargets(sessionId, 'control')[0] ?? deps.consent.activeTargets(sessionId, 'observe')[0]
    if (!target) return { handled: false, delegate: true, reason: 'no_control_consent' }
    const targetKey = normalizeObservationTarget(target).key
    const geometry = (parseScreenScope(target) !== undefined ? deps.captureStore.getGeometry(sessionId, targetKey) : undefined)
      ?? deps.captureStore.getGeometry(sessionId, 'screen')
      ?? deps.captureStore.getGeometry(sessionId, targetKey)
    const { left, top, width, height } = resolveProjectionBounds(geometry, deps, target)
    const built = buildAnnotationCoDriveEvent({
      sessionId,
      args: {
        x: left + norm1000ToPixel(request.x, width),
        y: top + norm1000ToPixel(request.y, height),
        ...(request.fromX === undefined ? {} : { from_x: left + norm1000ToPixel(request.fromX, width) }),
        ...(request.fromY === undefined ? {} : { from_y: top + norm1000ToPixel(request.fromY, height) }),
        ...(request.annotationShape ? { annotation_shape: request.annotationShape } : {}),
        ...(request.annotationNote ? { annotation_note: request.annotationNote } : {}),
        ...(request.annotationStep === undefined ? {} : { annotation_step: request.annotationStep }),
        ...(request.annotationAccent ? { annotation_accent: request.annotationAccent } : {}),
      },
    })
    deps.publishCoDrive?.(built.event)
    return { handled: true, delegate: false, observeOnly: true, inputDelivered: false, performed: 'annotate', point: built.point }
  }

  if (request.action === 'wait') {
    const ms = clampInt(request.waitMs ?? 500, 100, 2_000)
    const signal = deps.consent.getControlSignal(sessionId)
    try {
      await waitWithAbortSignal(ms, signal)
    } catch {
      return { handled: false, delegate: false, reason: 'control_stopped', inputDelivered: false }
    }
    let activeWindow: string | undefined
    const backend = deps.resolveBackend()
    if (backend.senseForeground !== undefined && !signal.aborted) {
      try {
        const fg = await backend.senseForeground(signal)
        if (fg) {
          const p = fg.processName ? sanitizeUiText(fg.processName, 80) : ''
          const t = fg.title ? sanitizeUiText(fg.title, 120) : ''
          activeWindow = p && t ? `[${p}] ${t}` : (t || p || undefined)
        }
      } catch (error: unknown) {
        reportObservationUnexpectedFallback('Skydive wait foreground probe', error, 'process')
      }
    }
    if (activeWindow === undefined) {
      const fgWin = deps.captureStore.getLastWindows(sessionId).find(w => w.isForeground === true)
      const p = fgWin?.processName ? sanitizeUiText(fgWin.processName, 80) : ''
      const t = fgWin?.title ? sanitizeUiText(fgWin.title, 120) : ''
      activeWindow = p && t ? `[${p}] ${t}` : (t || p || undefined)
    }
    return {
      handled: true,
      delegate: false,
      observeOnly: true,
      inputDelivered: false,
      performed: 'wait',
      ...(activeWindow === undefined ? {} : { activeWindow }),
    }
  }

  if (deps.isHeld(sessionId)) return { handled: false, delegate: false, reason: 'control_stopped' }
  const activeTarget = resolveActiveReflexTarget(deps.consent, deps.captureStore, sessionId)
  if (!activeTarget.ok) return { handled: false, delegate: true, reason: activeTarget.reason }
  const target = activeTarget.target
  if ((deps.platform ?? process.platform) !== 'win32') return { handled: false, delegate: true, reason: 'requires_control_review' }
  if (deps.redirector.hasUnsettledInput?.(sessionId)
    ?? deps.redirector.hasUnsettled?.(sessionId)
    ?? deps.redirector.isInFlight(sessionId)) {
    return { handled: false, delegate: false, reason: 'control_busy' }
  }

  if (request.action === 'scroll') {
    if (!Number.isInteger(request.deltaY) || request.deltaY === 0 || Math.abs(request.deltaY) > 12) {
      return { handled: false, delegate: true, reason: 'invalid_scroll' }
    }
    return runVerifiedForegroundAction(deps, sessionId, target, { kind: 'scroll', target, deltaY: request.deltaY }, 'scroll', {
      source: 'omni',
      ...obsExtra,
    })
  }

  if (request.action === 'press_key' || request.action === 'hotkey' || request.action === 'type_text') {
    for (const el of deps.captureStore.getUiTree(sessionId)?.elementsById.values() ?? []) {
      if (el.isFocused !== true) continue
      if (el.isPassword === true) return { handled: false, delegate: false, reason: 'password_blocked' }
      const label = sanitizeUiText(el.name, 64)
      if (label && isRiskyControlTarget(target, label, el.automationId, undefined, undefined, true)) {
        return { handled: false, delegate: true, reason: 'r2_requires_transactional' }
      }
    }
    let keyAction: ObservationAction
    try {
      if (request.action === 'press_key') {
        const key = request.key === ' ' ? ' ' : request.key.trim()
        normalizeSinglePressKey(key); keyAction = { kind: 'press_key', target, key }
      } else if (request.action === 'hotkey') {
        const keys = request.keys.map(k => (k === ' ' ? 'Space' : k.trim()))
        const vks = normalizeHotkeyVirtualKeys(keys)
        if (parseScreenScope(target) === undefined) assertWindowScopedHotkeyAllowed(vks)
        keyAction = { kind: 'hotkey', target, keys }
      } else {
        if (request.text.trim().length === 0 || request.text.length > 200 || hasCtrl(request.text)) return { handled: false, delegate: true, reason: 'invalid_text' }
        keyAction = { kind: 'type_text', target, text: request.text }
      }
    } catch { return { handled: false, delegate: true, reason: 'invalid_key' } }
    return runVerifiedForegroundAction(deps, sessionId, target, keyAction, keyAction.kind, { source: 'omni', ...obsExtra })
  }

  if (request.action === 'drag') {
    if (!isNormCoord(request.x) || !isNormCoord(request.y) || !isNormCoord(request.toX) || !isNormCoord(request.toY)) {
      return { handled: false, delegate: true, reason: 'invalid_coordinates' }
    }
    const perception = readCachedPerception(deps.captureStore, sessionId, target, (deps.now ?? Date.now)())
    if (!perception && parseScreenScope(target) === undefined) return { handled: false, delegate: true, reason: 'stale_cache' }
    if (perception && isCommandSurfaceTarget(target, perception.windowTitle, perception.processName)) {
      return { handled: false, delegate: false, reason: 'blocked_command_surface' }
    }
    const projGeo = perception?.projectionGeometry ?? perception?.geometry ?? deps.captureStore.getGeometry(sessionId, 'screen')
    const { left, top, width, height } = resolveProjectionBounds(projGeo, deps, target)
    const startPt: FastMousePoint = { x: left + norm1000ToPixel(request.x, width), y: top + norm1000ToPixel(request.y, height) }
    const endPt: FastMousePoint = { x: left + norm1000ToPixel(request.toX, width), y: top + norm1000ToPixel(request.toY, height) }
    if (perception) {
      const startCheck = snapNormPointToUiTarget({
        normX: request.x,
        normY: request.y,
        rawTarget: target,
        allowR2: false,
        scopeConsented: true,
        geometry: perception.geometry,
        ...(perception.projectionGeometry ? { projectionGeometry: perception.projectionGeometry } : {}),
        ...(perception.uiElements ? { uiElements: perception.uiElements } : {}),
        ...(perception.ocrLines ? { ocrLines: perception.ocrLines } : {}),
        ...(perception.windowTitle ? { windowTitle: perception.windowTitle } : {}),
        ...(perception.processName ? { processName: perception.processName } : {}),
      })
      if (!startCheck.ok) return { handled: false, delegate: true, reason: startCheck.reason }
    }
    const dragAction: ObservationAction = {
      kind: 'drag', target, x: startPt.x, y: startPt.y, toX: endPt.x, toY: endPt.y, button: 'left', coordinateSpace: 'screen',
    }
    return runVerifiedForegroundAction(deps, sessionId, target, dragAction, 'drag', { point: startPt, source: 'omni', ...obsExtra })
  }

  if (!isNormCoord(request.x) || !isNormCoord(request.y)) return { handled: false, delegate: true, reason: 'invalid_coordinates' }
  const perception = readCachedPerception(deps.captureStore, sessionId, target, (deps.now ?? Date.now)())
  if (!perception) {
    if (parseScreenScope(target) === undefined) return { handled: false, delegate: true, reason: 'stale_cache' }
    const targetKey = normalizeObservationTarget(target).key
    const screenGeom = deps.captureStore.getGeometry(sessionId, targetKey) ?? deps.captureStore.getGeometry(sessionId, 'screen')
    const { left, top, width, height } = resolveProjectionBounds(screenGeom, deps, target)
    const directPoint: FastMousePoint = {
      x: left + norm1000ToPixel(request.x, width),
      y: top + norm1000ToPixel(request.y, height),
    }
    const directAction: ObservationAction = request.action === 'double_click'
      ? { kind: 'double_click', target, x: directPoint.x, y: directPoint.y, button: 'left', coordinateSpace: 'screen' }
      : { kind: 'click', target, x: directPoint.x, y: directPoint.y, button: request.action === 'right_click' ? 'right' : 'left', coordinateSpace: 'screen' }
    return runVerifiedForegroundAction(deps, sessionId, target, directAction, directAction.kind, {
      point: directPoint,
      source: 'omni',
      ...obsExtra,
    })
  }
  if (isCommandSurfaceTarget(target, perception.windowTitle, perception.processName)) {
    return { handled: false, delegate: false, reason: 'blocked_command_surface' }
  }
  const snapped = snapNormPointToUiTarget({
    normX: request.x,
    normY: request.y,
    rawTarget: target,
    allowR2: false,
    scopeConsented: true,
    geometry: perception.geometry,
    ...(request.targetName ? { targetName: request.targetName } : {}),
    ...(perception.projectionGeometry ? { projectionGeometry: perception.projectionGeometry } : {}),
    ...(perception.uiElements ? { uiElements: perception.uiElements } : {}),
    ...(perception.ocrLines ? { ocrLines: perception.ocrLines } : {}),
    ...(perception.windowTitle ? { windowTitle: perception.windowTitle } : {}),
    ...(perception.processName ? { processName: perception.processName } : {}),
  })
  if (!snapped.ok) return { handled: false, delegate: true, reason: snapped.reason }
  const action: ObservationAction = request.action === 'double_click'
    ? { kind: 'double_click', target, x: snapped.point.x, y: snapped.point.y, button: 'left', coordinateSpace: 'screen' }
    : { kind: 'click', target, x: snapped.point.x, y: snapped.point.y, button: request.action === 'right_click' ? 'right' : 'left', coordinateSpace: 'screen' }
  return runVerifiedForegroundAction(deps, sessionId, target, action, action.kind, {
    point: snapped.point, ...(snapped.snappedTo ? { snappedTo: snapped.snappedTo } : {}), source: 'omni', ...obsExtra,
  })
}

/**
 * Create a scoped runner wrapping direct Skydive Tier-1/Tier-2 dispatches with agent lookup,
 * read-only/dry-run guards, and standalone Ghost Spotlight CoDrive session lifecycle.
 */
export function createDirectSkydiveRunner(host: {
  readonly findAgent: (sessionId: SessionId) => { readonly isReadOnly: boolean; readonly isSkydiveTurn: () => boolean } | undefined
  readonly getCaptureStore: () => ObservationCaptureStore | undefined
  readonly signal: AbortSignal
  readonly isDryRunDefault: () => boolean
  readonly isContinuousRunning: (sessionId: SessionId) => boolean
  readonly beginCoDrive: (sessionId: SessionId) => void
  readonly endCoDrive: (sessionId: SessionId) => void
  readonly baseDeps: Omit<SkydiveDirectReflexDeps, 'captureStore'>
}) {
  const speculativeStore = host.baseDeps.speculativeStore ?? new SkydiveSpeculativeHoverStore()
  const execute = async (
    sid: SessionId,
    skipReadOnly: boolean,
    run: (deps: SkydiveDirectReflexDeps) => Promise<SkydiveDirectActionResult>,
  ): Promise<SkydiveDirectActionResult> => {
    const agent = host.findAgent(sid)
    const captureStore = host.getCaptureStore()
    if (!agent || !captureStore || host.signal.aborted) {
      return { handled: false, delegate: false, reason: 'control_stopped' }
    }
    if (!skipReadOnly && (host.isDryRunDefault() || agent.isReadOnly)) {
      return { handled: false, delegate: false, reason: 'read_only' }
    }
    const usesFastPlane = host.baseDeps.fastInput !== undefined && host.baseDeps.capabilities !== undefined
    const standalone = !usesFastPlane && !skipReadOnly && !agent.isSkydiveTurn() && !host.isContinuousRunning(sid)
    if (standalone) host.beginCoDrive(sid)
    try {
      return await run({ ...host.baseDeps, captureStore, speculativeStore })
    } finally {
      if (standalone && !agent.isSkydiveTurn() && !host.baseDeps.redirector.isInFlight(sid)) {
        host.endCoDrive(sid)
      }
    }
  }
  const speculate = async (
    sid: SessionId,
    request: SkydiveSpeculativeHoverRequest,
  ): Promise<SkydiveSpeculativeHoverResult> => {
    const agent = host.findAgent(sid)
    const captureStore = host.getCaptureStore()
    if (!agent || !captureStore || host.signal.aborted) {
      return { armed: false, reason: 'control_stopped' }
    }
    return speculateDirectNamedTarget({ ...host.baseDeps, captureStore, speculativeStore }, sid, request)
  }
  const clearSpeculation = (sid: SessionId): void => {
    speculativeStore.clear(sid, host.baseDeps.publishCoDrive)
  }
  const prewarm = (sid: SessionId): void => {
    if (host.baseDeps.capabilities !== undefined) {
      host.baseDeps.capabilities.prewarm(sid, {
        onInspected: (inspected) => {
          mirrorInspectedWindowToCaptureStore(host.getCaptureStore(), sid, inspected)
        },
      })
      return
    }
    prewarmDirectSkydivePerception({
      resolveBackend: host.baseDeps.resolveBackend,
      getCaptureStore: host.getCaptureStore,
      consent: host.baseDeps.consent,
      snapLiveVision: host.baseDeps.snapLiveVision,
      isUnavailable: host.baseDeps.isUnavailable,
      signal: host.signal,
    }, sid)
  }
  return Object.assign(execute, { prewarm, speculate, clearSpeculation })
}
