/**
 * Speculative partial-ASR hover ticket store, active reflex target resolution,
 * and background/Turn-1 `ObservationCaptureStore` perception prewarm helpers.
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { filterTargetWindows, type ExtendedObservationBackend } from './backend.ts'
import { samePhysicalCaptureBounds } from './capture-geometry-utils.ts'
import type { ObservationCaptureStore } from './capture-store.ts'
import { normalizeObservationTarget, type ObservationConsentManager } from './consent.ts'
import { commitAtomicFrame } from './frame-snapshot.ts'
import { parseScreenScope } from './screen-target.ts'
import type { ActionVerificationBaseline } from './tools-verify-roi.ts'
import type { CaptureGeometry, CoDriveEvent, FastMousePoint, ObservationBackend, ScreenInspectionResult } from './types.ts'
import { reportObservationUnexpectedFallback } from './ui-tree-utils.ts'

export const SPECULATIVE_DEDUP_RADIUS_PX = 2
const PREWARM_UI_CACHE_FRESH_MS = 12_000
const PREWARM_UI_TIMEOUT_MS = 1_500
export const SPECULATIVE_TICKET_TTL_MS = 2_500
const SPECULATIVE_CONSUME_RADIUS_PX = 16

export interface SkydiveSpeculativeHoverTicket {
  readonly utteranceId: string
  readonly targetKey: string
  readonly resolvedLabel: string
  readonly point: FastMousePoint
  readonly bounds: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
  readonly geometry: CaptureGeometry
  readonly perceptionGeneration: number
  readonly armedAtMs: number
  readonly baselinePromise: Promise<ActionVerificationBaseline | undefined>
  baseline?: ActionVerificationBaseline
}

/** Single-owner per-session store managing read-only partial-ASR speculative pre-hover tickets and ROI baselines. */
export class SkydiveSpeculativeHoverStore {
  private readonly tickets = new Map<SessionId, SkydiveSpeculativeHoverTicket>()

  peek(sessionId: SessionId): SkydiveSpeculativeHoverTicket | undefined {
    return this.tickets.get(sessionId)
  }

  set(sessionId: SessionId, ticket: SkydiveSpeculativeHoverTicket): void {
    this.tickets.set(sessionId, ticket)
  }

  clear(sessionId: SessionId, publishCoDrive?: (event: CoDriveEvent) => void): boolean {
    const had = this.tickets.delete(sessionId)
    if (had) {
      publishCoDrive?.({ active: false, sessionId, phase: 'paused', reason: 'speculation_aborted' })
    }
    return had
  }

  async consumeMatchingBaseline(input: {
    readonly sessionId: SessionId
    readonly targetKey: string
    readonly point: FastMousePoint | undefined
    readonly currentGeometry: CaptureGeometry | undefined
    readonly perceptionGeneration: number
    readonly nowMs: number
  }): Promise<ActionVerificationBaseline | undefined> {
    const ticket = this.tickets.get(input.sessionId)
    if (ticket === undefined) return undefined
    this.tickets.delete(input.sessionId)
    if (input.point === undefined) return undefined
    const age = input.nowMs - ticket.armedAtMs
    if (
      ticket.targetKey !== input.targetKey
      || ticket.perceptionGeneration !== input.perceptionGeneration
      || !Number.isFinite(age)
      || age < 0
      || age > SPECULATIVE_TICKET_TTL_MS
    ) {
      return undefined
    }
    if (input.currentGeometry !== undefined && !samePhysicalCaptureBounds(ticket.geometry, input.currentGeometry)) {
      return undefined
    }
    if (Math.hypot(ticket.point.x - input.point.x, ticket.point.y - input.point.y) > SPECULATIVE_CONSUME_RADIUS_PX) {
      return undefined
    }
    const resolved = ticket.baseline ?? await ticket.baselinePromise
    return resolved?.roi !== undefined ? resolved : undefined
  }
}

/**
 * Resolve one authorized control target for zero-LLM Skydive shortcuts and prewarm.
 * When multiple targets are granted, selects the granted target matching the current foreground
 * window (falling back to a granted primary `'screen'` scope) instead of disabling all shortcuts.
 */
export function resolveActiveReflexTarget(
  consent: Pick<ObservationConsentManager, 'activeTargets' | 'hasSessionGrant'>,
  captureStore: ObservationCaptureStore | undefined,
  sessionId: SessionId,
):
  | { readonly ok: true; readonly target: string }
  | { readonly ok: false; readonly reason: 'no_control_consent' | 'requires_control_review' } {
  const granted = consent.activeTargets(sessionId, 'control')
    .filter(target => consent.hasSessionGrant(sessionId, 'control', target))
  const [firstGranted] = granted
  if (firstGranted === undefined) return { ok: false, reason: 'no_control_consent' }
  if (granted.length === 1) return { ok: true, target: firstGranted }
  const windows = captureStore?.getLastWindows(sessionId) ?? []
  const cachedUi = captureStore?.getUiTree(sessionId)
  const fgWindow = windows.find(w => w.isForeground === true)
    ?? (cachedUi?.windowIdentity?.pid
      ? {
        id: cachedUi.windowIdentity.pid,
        processName: cachedUi.windowIdentity.processName,
        title: cachedUi.windowIdentity.title,
        ...(cachedUi.windowHandle?.windowId ? { windowId: cachedUi.windowHandle.windowId } : {}),
        isForeground: true,
      }
      : undefined)
  if (fgWindow !== undefined) {
    const specificMatches = granted.filter(
      target => parseScreenScope(target) === undefined && filterTargetWindows([fgWindow], target).length > 0,
    )
    const [firstMatch] = specificMatches
    if (firstMatch !== undefined) {
      if (specificMatches.length === 1) return { ok: true, target: firstMatch }
      const uiMatch = cachedUi
        ? specificMatches.find(target => normalizeObservationTarget(target).key === cachedUi.targetKey)
        : undefined
      return { ok: true, target: uiMatch ?? firstMatch }
    }
  }
  const screenGrant = granted.find(target => parseScreenScope(target)?.kind === 'primary')
    ?? granted.find(target => parseScreenScope(target) !== undefined)
  if (screenGrant !== undefined) return { ok: true, target: screenGrant }
  return { ok: false, reason: 'requires_control_review' }
}

/**
 * Mirror verified `LiveVisionStreamManager` window inspection geometry, window metadata, UI tree,
 * and raw PNG bytes into `ObservationCaptureStore` so Turn-1 direct reflex & Omni fast actions have
 * warm target perception before the first LLM tool turn.
 */
export function mirrorInspectedWindowToCaptureStore(
  captureStore: ObservationCaptureStore | undefined,
  sessionId: SessionId,
  inspected: ScreenInspectionResult,
  options?: { readonly backgroundOnly?: boolean },
): { readonly geometryInvalidated: boolean } {
  if (!captureStore) return { geometryInvalidated: false }
  const targetKey = normalizeObservationTarget(inspected.target).key
  const existingGeo = captureStore.getGeometry(sessionId, targetKey)
  const existingShot = captureStore.getLastScreenshot(sessionId)
  const hasModelVisibleFrame = existingShot?.targetKey === targetKey
    && (existingShot.fused !== undefined || existingShot.attachmentId !== undefined)
  let uiGeometry = inspected.captureGeometry
  let geometryInvalidated = false
  if (options?.backgroundOnly === true && hasModelVisibleFrame) {
    if (existingGeo !== undefined && inspected.captureGeometry !== undefined
      && samePhysicalCaptureBounds(existingGeo, inspected.captureGeometry)) {
      // Preserve active model-visible resolution and lastScreenshot when background LiveVision ticks on unchanged bounds.
      uiGeometry = existingGeo
    } else {
      // Window moved (or was already invalidated) under an active model frame: keep stale geometry cleared and never overwrite with 1568px.
      if (existingGeo !== undefined) {
        commitAtomicFrame(captureStore, sessionId, { targetKey, geometry: undefined, deleteGeometryWhenMissing: true })
        captureStore.bumpPerceptionGeneration(sessionId)
      }
      if (captureStore.getUiTree(sessionId)?.targetKey === targetKey) captureStore.deleteUiTree(sessionId)
      uiGeometry = undefined
      geometryInvalidated = true
    }
  } else if (options?.backgroundOnly === true && existingGeo !== undefined && inspected.captureGeometry !== undefined
    && samePhysicalCaptureBounds(existingGeo, inspected.captureGeometry)) {
    uiGeometry = existingGeo
  } else {
    const geometry = inspected.screenshotPng === undefined && existingGeo !== undefined
      && inspected.captureGeometry !== undefined && samePhysicalCaptureBounds(existingGeo, inspected.captureGeometry)
      ? { ...inspected.captureGeometry, outputWidth: existingGeo.outputWidth, outputHeight: existingGeo.outputHeight }
      : inspected.captureGeometry
    uiGeometry = geometry
    commitAtomicFrame(captureStore, sessionId, {
      targetKey, geometry, deleteGeometryWhenMissing: false,
      png: inspected.screenshotPng, skipScreenshotIfMatched: true,
    })
  }
  if (inspected.activeWindow || (inspected.windows && inspected.windows.length > 0)) {
    captureStore.mergeLastWindows(sessionId, inspected.windows, inspected.activeWindow)
  }
  if (!geometryInvalidated && inspected.uiTree && inspected.uiTree.elements.length > 0) {
    captureStore.setSessionUiTree(sessionId, targetKey, inspected.target, inspected.uiTree, inspected.activeWindow, {
      ...(uiGeometry ? { lastScreenshotGeometry: uiGeometry } : {}),
    })
  }
  return { geometryInvalidated }
}

export function prewarmDirectSkydivePerception(deps: {
  readonly resolveBackend: () => ObservationBackend
  readonly getCaptureStore: () => ObservationCaptureStore | undefined
  readonly consent: Pick<ObservationConsentManager, 'activeTargets' | 'hasSessionGrant'>
  readonly snapLiveVision: (sessionId: SessionId) => void
  readonly isUnavailable: (sessionId: SessionId) => boolean
  readonly signal: AbortSignal
  readonly now?: () => number
}, sessionId: SessionId): void {
  if (deps.signal.aborted || deps.isUnavailable(sessionId)) return
  const backend: ObservationBackend & Partial<ExtendedObservationBackend> = deps.resolveBackend()
  try { backend.warmWorker?.() } catch (error: unknown) { reportObservationUnexpectedFallback('Skydive worker prewarm', error, 'process') }
  if (deps.consent.activeTargets(sessionId, 'control').length > 0 || deps.consent.activeTargets(sessionId, 'observe').length > 0) {
    deps.snapLiveVision(sessionId)
  }
  const captureStore = deps.getCaptureStore()
  if (!captureStore) return
  const activeTarget = resolveActiveReflexTarget(deps.consent, captureStore, sessionId)
  if (!activeTarget.ok) return
  const target = activeTarget.target
  const targetKey = normalizeObservationTarget(target).key
  const cachedUi = captureStore.getUiTree(sessionId)
  const cachedGeo = captureStore.getGeometry(sessionId, targetKey)
  const geoAge = cachedGeo ? (deps.now ?? Date.now)() - Date.parse(cachedGeo.capturedAt) : Number.POSITIVE_INFINITY
  if (cachedUi?.targetKey === targetKey && cachedUi.elementsById.size > 0
    && Number.isFinite(geoAge) && geoAge >= 0 && geoAge <= PREWARM_UI_CACHE_FRESH_MS) return
  const prewarmSignal = AbortSignal.any([deps.signal, AbortSignal.timeout(PREWARM_UI_TIMEOUT_MS)])
  void backend.inspectScreen({ target, includeScreenshot: false, includeUiTree: true }, prewarmSignal)
    .then((inspected) => {
      if (deps.signal.aborted || deps.isUnavailable(sessionId) || !deps.consent.hasSessionGrant(sessionId, 'control', target)) return
      if (normalizeObservationTarget(inspected.target).key !== targetKey) return
      mirrorInspectedWindowToCaptureStore(captureStore, sessionId, inspected)
    })
    .catch((error: unknown) => {
      if (!deps.signal.aborted) reportObservationUnexpectedFallback('Skydive UIA prewarm', error, 'process')
    })
}
