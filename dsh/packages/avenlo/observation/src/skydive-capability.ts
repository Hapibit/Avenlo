/**
 * Control Plane: per-session {@link PreparedControlCapability} lifecycle manager.
 * Prepares CoDrive lease readiness, Win32 worker warmup, target window identity (`windowId`/`pid`/`exePath`),
 * perception freshness, and security UIA coverage OFF the critical input path so `FastInputDispatcher`
 * can validate everything synchronously in memory (`< 1 ms`).
 * Strictly instance-owned (zero singletons, zero global `WeakMap`s, zero `globalThis` caches).
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-capability
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { filterTargetWindows, MAX_CUA_ELEMENTS, matchesStableExePath, type ExtendedObservationBackend } from './backend.ts'
import type { ObservationCaptureStore } from './capture-store.ts'
import { normalizeObservationTarget, type ObservationConsentManager } from './consent.ts'
import { pickDefined } from './internal-utils.ts'
import { parseScreenScope } from './screen-target.ts'
import { isCommandSurfaceTarget } from './skydive-security.ts'
import {
  recordInspectionSecurityGuards,
  resolveSecurityWindowIdentity,
  scheduleBackgroundSecurityUiScan,
  type SkydiveSecurityGuardSink,
} from './skydive-security.ts'
import { scopeScreenInspection } from './tools-capture.ts'
import type { ObservationStateRegistry } from './state.ts'
import type { ObservationAtomicAction, ObservationBackend, ObservedWindow } from './types.ts'
import { reportObservationUnexpectedFallback } from './ui-tree-utils.ts'

/** Default backstop TTL in milliseconds for an armed {@link PreparedControlCapability}.
 * Real invalidation is driven by window/process/generation changes inside `validateSync`. */
export const DEFAULT_CAPABILITY_TTL_MS = 30_000

/** Low-risk R0/R1 foreground actions permitted on the Skydive fast input data plane. */
export const DEFAULT_ALLOWED_FAST_ACTIONS: readonly ObservationAtomicAction['kind'][] = [
  'click',
  'double_click',
  'triple_click',
  'hover',
  'scroll',
  'drag',
  'press_key',
  'hotkey',
  'type_text',
]

/** Verified window/process target identity bound to a {@link PreparedControlCapability}. */
export interface PreparedTargetIdentity {
  readonly windowId?: string
  readonly pid?: number
  readonly exePath?: string
  readonly processName?: string
}

/** Short-lived, lease-bound capability permitting zero-wait fast native input dispatch. */
export interface PreparedControlCapability {
  readonly sessionId: SessionId
  readonly leaseId: string
  readonly targetKey: string
  readonly targetLabel: string
  readonly target: PreparedTargetIdentity
  readonly controlGeneration: number
  readonly sessionGeneration: number
  readonly perceptionGeneration: number
  readonly securityGeneration: number
  readonly armed: true
  readonly createdAt: number
  readonly expiresAt: number
  readonly allowedFastActions: readonly ObservationAtomicAction['kind'][]
}

/** Synchronous snapshot of a session's active CoDrive takeover lease. */
export interface ActiveTakeoverLeaseSnapshot {
  readonly leaseId?: string
  readonly armed: boolean
  readonly required: boolean
  readonly listenersConnected: boolean
}

/** Structured rejection reason when a fast-path capability fails synchronous validation. */
export type CapabilityInvalidReason =
  | 'capability_missing'
  | 'capability_expired'
  | 'lease_not_armed'
  | 'lease_revoked'
  | 'control_stopped'
  | 'control_generation_changed'
  | 'session_generation_changed'
  | 'stale_perception'
  | 'stale_security'
  | 'stale_target'
  | 'exe_mismatch'
  | 'unsupported_fast_action'
  | 'no_control_consent'

/** Synchronous validation verdict returned by {@link SkydiveCapabilityService.validateSync}. */
export type CapabilityValidationOutcome =
  | { readonly ok: true; readonly capability: PreparedControlCapability }
  | { readonly ok: false; readonly reason: CapabilityInvalidReason }

/** Runtime dependencies injected into one observation-plugin-scoped {@link SkydiveCapabilityService}. */
export interface SkydiveCapabilityServiceDeps {
  readonly consent: Pick<
    ObservationConsentManager,
    'activeTargets' | 'controlGeneration' | 'getSessionSignal' | 'hasSessionGrant' | 'isSkydiveAutoSuppressed'
  > & { readonly hasEffectiveSessionGrant?: ObservationConsentManager['hasEffectiveSessionGrant'] }
  readonly states: Pick<ObservationStateRegistry, 'generation'>
  readonly getCaptureStore: () => ObservationCaptureStore | undefined
  readonly getGuardStore: () => SkydiveSecurityGuardSink | undefined
  readonly resolveBackend: () => ObservationBackend
  readonly getTakeoverLease: (sessionId: SessionId) => ActiveTakeoverLeaseSnapshot
  readonly beginTakeoverLease?: (sessionId: SessionId) => void
  readonly isHeld: (sessionId: SessionId) => boolean
  readonly isUnavailable: (sessionId: SessionId) => boolean
  readonly snapLiveVision?: (sessionId: SessionId) => void
  readonly signal: AbortSignal
  readonly ttlMs?: number
  readonly now?: () => number
  readonly logger?: { debug(message: string, ...args: unknown[]): void }
}

const PREWARM_UI_CACHE_FRESH_MS = 12_000
const PREWARM_UI_TIMEOUT_MS = 1_500

function targetMatchesIdentity(
  expected: PreparedTargetIdentity,
  actual: PreparedTargetIdentity,
): 'ok' | 'stale_target' | 'exe_mismatch' {
  if (expected.windowId !== undefined && actual.windowId !== expected.windowId) return 'stale_target'
  if (expected.pid !== undefined && actual.pid !== expected.pid) return 'stale_target'
  if (expected.exePath !== undefined) {
    if (actual.exePath === undefined) return 'exe_mismatch'
    if (!matchesStableExePath(actual.exePath, expected.exePath, actual.processName)) return 'exe_mismatch'
  }
  return 'ok'
}

function resolveForegroundWindowFromStore(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  targetLabel: string,
): ObservedWindow | undefined {
  const windows = captureStore.getLastWindows(sessionId)
  const isScreen = parseScreenScope(targetLabel) !== undefined
  if (isScreen) {
    return windows.find(w => w.isForeground === true) ?? windows[0]
  }
  const matched = filterTargetWindows(windows, targetLabel)
  const fgMatched = matched.find(w => w.isForeground === true) ?? matched[0]
  if (fgMatched !== undefined) return fgMatched
  const cachedUi = captureStore.getUiTree(sessionId)
  if (cachedUi?.targetKey === normalizeObservationTarget(targetLabel).key && cachedUi.windowIdentity?.pid) {
    return {
      id: cachedUi.windowIdentity.pid,
      processName: cachedUi.windowIdentity.processName,
      title: cachedUi.windowIdentity.title,
      ...(cachedUi.windowHandle?.windowId ? { windowId: cachedUi.windowHandle.windowId } : {}),
      ...(cachedUi.windowHandle?.exePath ? { exePath: cachedUi.windowHandle.exePath } : {}),
      isForeground: true,
    }
  }
  return undefined
}

/**
 * Instance-scoped Control Plane managing per-session {@link PreparedControlCapability} entries,
 * speech-onset/background prewarm deduplication, and synchronous fast-path capability checks.
 */
export class SkydiveCapabilityService {
  private readonly capabilities = new Map<SessionId, PreparedControlCapability>()
  private readonly prewarmInFlight = new Set<SessionId>()
  private readonly rearmTimers = new Map<SessionId, ReturnType<typeof setTimeout>>()
  private readonly rearmEpochs = new Map<SessionId, number>()
  private disposed = false
  private readonly ttlMs: number

  constructor(private readonly deps: SkydiveCapabilityServiceDeps) {
    this.ttlMs = deps.ttlMs ?? DEFAULT_CAPABILITY_TTL_MS
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private hasControlGrant(sessionId: SessionId, targetLabel: string): boolean {
    return this.deps.consent.hasEffectiveSessionGrant?.(sessionId, 'control', targetLabel)
      ?? this.deps.consent.hasSessionGrant(sessionId, 'control', targetLabel)
  }

  /** Read the raw stored capability for `sessionId` (if any). */
  get(sessionId: SessionId): PreparedControlCapability | undefined {
    return this.capabilities.get(sessionId)
  }

  private clearRearmTimer(sessionId: SessionId): void {
    const existing = this.rearmTimers.get(sessionId)
    if (existing !== undefined) {
      clearTimeout(existing)
      this.rearmTimers.delete(sessionId)
    }
  }

  /** Immediately invalidate and remove any prepared capability for `sessionId`. */
  invalidate(sessionId: SessionId): void {
    this.clearRearmTimer(sessionId)
    this.rearmEpochs.set(sessionId, (this.rearmEpochs.get(sessionId) ?? 0) + 1)
    this.capabilities.delete(sessionId)
  }

  /** Immediately invalidate all prepared capabilities across all sessions (panic/reset/dispose). */
  invalidateAll(): void {
    for (const timer of this.rearmTimers.values()) clearTimeout(timer)
    this.rearmTimers.clear()
    for (const sid of this.rearmEpochs.keys()) this.rearmEpochs.set(sid, (this.rearmEpochs.get(sid) ?? 0) + 1)
    this.capabilities.clear()
    this.prewarmInFlight.clear()
  }

  /**
   * Build and arm a fresh {@link PreparedControlCapability} from current lease, consent, capture,
   * and security store state. Returns `undefined` without throwing when prerequisites are not ready.
   */
  prepare(
    sessionId: SessionId,
    options: {
      readonly targetLabel?: string
      readonly targetOverride?: PreparedTargetIdentity
      readonly allowedFastActions?: readonly ObservationAtomicAction['kind'][]
      readonly requireSecurityCoverage?: boolean
    } = {},
  ): PreparedControlCapability | undefined {
    if (this.disposed || this.deps.signal.aborted || this.deps.isHeld(sessionId) || this.deps.isUnavailable(sessionId)) {
      this.capabilities.delete(sessionId)
      return undefined
    }
    const captureStore = this.deps.getCaptureStore()
    const guardStore = this.deps.getGuardStore()
    if (!captureStore || !guardStore) {
      this.capabilities.delete(sessionId)
      return undefined
    }
    const lease = this.deps.getTakeoverLease(sessionId)
    if (!lease.armed || !lease.leaseId) {
      this.capabilities.delete(sessionId)
      return undefined
    }
    const targetLabel = options.targetLabel ?? this.resolveDefaultTarget(sessionId, captureStore)
    if (!targetLabel || !this.hasControlGrant(sessionId, targetLabel)) {
      this.capabilities.delete(sessionId)
      return undefined
    }
    const targetKey = normalizeObservationTarget(targetLabel).key
    const fgWin = resolveForegroundWindowFromStore(captureStore, sessionId, targetLabel)
    const cachedUi = captureStore.getUiTree(sessionId)
    const geometry = captureStore.getGeometry(sessionId, targetKey)
    const isScreen = parseScreenScope(targetLabel) !== undefined
    const target: PreparedTargetIdentity = options.targetOverride ?? {
      ...(fgWin?.windowId
        ? { windowId: fgWin.windowId }
        : (!isScreen && geometry?.hwnd ? { windowId: String(geometry.hwnd) }
          : (cachedUi?.targetKey === targetKey && cachedUi.windowHandle?.windowId
            ? { windowId: cachedUi.windowHandle.windowId } : {}))),
      ...(fgWin?.id && fgWin.id > 0
        ? { pid: fgWin.id }
        : (!isScreen && geometry?.pid && geometry.pid > 0 ? { pid: geometry.pid }
          : (cachedUi?.targetKey === targetKey && cachedUi.windowHandle?.pid
            ? { pid: cachedUi.windowHandle.pid } : {}))),
      ...(fgWin?.exePath
        ? { exePath: fgWin.exePath }
        : (cachedUi?.targetKey === targetKey && cachedUi.windowHandle?.exePath
          ? { exePath: cachedUi.windowHandle.exePath } : {})),
      ...(fgWin?.processName
        ? { processName: fgWin.processName }
        : (cachedUi?.targetKey === targetKey && cachedUi.windowIdentity?.processName
          ? { processName: cachedUi.windowIdentity.processName } : {})),
    }

    if (options.requireSecurityCoverage !== false) {
      const activeWindowId = resolveSecurityWindowIdentity({
        captureStore,
        sessionId,
        targetKey,
        targetLabel,
        ...(fgWin ? { observedWindow: fgWin } : {}),
      })
      if (guardStore.hasSecurityUiCoverage?.(captureStore, sessionId, targetKey, activeWindowId) !== true) {
        this.capabilities.delete(sessionId)
        return undefined
      }
    }

    const createdAt = this.now()
    const capability: PreparedControlCapability = {
      sessionId,
      leaseId: lease.leaseId,
      targetKey,
      targetLabel,
      target,
      controlGeneration: this.deps.consent.controlGeneration(sessionId),
      sessionGeneration: this.deps.states.generation(sessionId),
      perceptionGeneration: captureStore.perceptionGeneration(sessionId),
      securityGeneration: guardStore.securityGeneration?.(sessionId) ?? guardStore.securityScanEpoch?.(sessionId) ?? 0,
      armed: true,
      createdAt,
      expiresAt: createdAt + this.ttlMs,
      allowedFastActions: options.allowedFastActions ?? DEFAULT_ALLOWED_FAST_ACTIONS,
    }
    this.capabilities.set(sessionId, capability)
    return capability
  }

  /**
   * Synchronously validate a capability in memory against live lease, generations, TTL, target
   * window/process/exePath identity, security coverage, and allowed action set (zero I/O, zero await).
   */
  validateSync(input: {
    readonly sessionId: SessionId
    readonly capability?: PreparedControlCapability
    readonly leaseId: string
    readonly actionKind: ObservationAtomicAction['kind']
    readonly targetIdentity: PreparedTargetIdentity
    readonly perceptionGeneration: number
    readonly securityGeneration?: number
    readonly requireSecurityCoverage?: boolean
  }): CapabilityValidationOutcome {
    const { sessionId, leaseId, actionKind, targetIdentity, perceptionGeneration } = input
    const cap = input.capability ?? this.capabilities.get(sessionId)
    if (cap === undefined) return { ok: false, reason: 'capability_missing' }
    if (this.deps.signal.aborted || this.deps.isHeld(sessionId) || this.deps.isUnavailable(sessionId)) {
      this.capabilities.delete(sessionId)
      return { ok: false, reason: 'control_stopped' }
    }
    const nowMs = this.now()
    if (nowMs >= cap.expiresAt) {
      this.capabilities.delete(sessionId)
      return { ok: false, reason: 'capability_expired' }
    }
    const liveLease = this.deps.getTakeoverLease(sessionId)
    if (!liveLease.leaseId) {
      this.capabilities.delete(sessionId)
      return { ok: false, reason: 'lease_revoked' }
    }
    if (!liveLease.armed) {
      return { ok: false, reason: 'lease_not_armed' }
    }
    if (cap.sessionId !== sessionId || cap.leaseId !== leaseId || liveLease.leaseId !== cap.leaseId) {
      this.capabilities.delete(sessionId)
      return { ok: false, reason: 'lease_revoked' }
    }
    if (!this.hasControlGrant(sessionId, cap.targetLabel)) {
      this.capabilities.delete(sessionId)
      return { ok: false, reason: 'no_control_consent' }
    }
    if (this.deps.consent.controlGeneration(sessionId) !== cap.controlGeneration) {
      this.capabilities.delete(sessionId)
      return { ok: false, reason: 'control_generation_changed' }
    }
    if (this.deps.states.generation(sessionId) !== cap.sessionGeneration) {
      this.capabilities.delete(sessionId)
      return { ok: false, reason: 'session_generation_changed' }
    }
    const captureStore = this.deps.getCaptureStore()
    const guardStore = this.deps.getGuardStore()
    if (!captureStore || !guardStore) {
      this.capabilities.delete(sessionId)
      return { ok: false, reason: 'capability_missing' }
    }
    if (!cap.allowedFastActions.includes(actionKind)) {
      return { ok: false, reason: 'unsupported_fast_action' }
    }
    const envelopeMatch = targetMatchesIdentity(cap.target, targetIdentity)
    if (envelopeMatch !== 'ok') {
      return { ok: false, reason: envelopeMatch }
    }
    const liveFg = resolveForegroundWindowFromStore(captureStore, sessionId, cap.targetLabel)
    if (liveFg !== undefined && (
      isCommandSurfaceTarget(liveFg.title)
      || isCommandSurfaceTarget(liveFg.processName)
      || isCommandSurfaceTarget(liveFg.exePath)
    )) {
      this.capabilities.delete(sessionId)
      return { ok: false, reason: 'stale_target' }
    }
    if (liveFg !== undefined && (cap.target.windowId !== undefined || cap.target.pid !== undefined || cap.target.exePath !== undefined)) {
      const liveMatch = targetMatchesIdentity(cap.target, {
        ...(liveFg.windowId ? { windowId: liveFg.windowId } : {}),
        ...(liveFg.id > 0 ? { pid: liveFg.id } : {}),
        ...(liveFg.exePath ? { exePath: liveFg.exePath } : {}),
        processName: liveFg.processName,
      })
      if (liveMatch !== 'ok') {
        this.capabilities.delete(sessionId)
        return { ok: false, reason: liveMatch }
      }
    }
    if (captureStore.perceptionGeneration(sessionId) !== cap.perceptionGeneration
      || perceptionGeneration !== cap.perceptionGeneration) {
      this.capabilities.delete(sessionId)
      return { ok: false, reason: 'stale_perception' }
    }
    const liveSecGen = guardStore.securityGeneration?.(sessionId) ?? guardStore.securityScanEpoch?.(sessionId) ?? 0
    if (liveSecGen !== cap.securityGeneration
      || (input.securityGeneration !== undefined && input.securityGeneration !== cap.securityGeneration)) {
      this.capabilities.delete(sessionId)
      return { ok: false, reason: 'stale_security' }
    }
    if (input.requireSecurityCoverage !== false) {
      const activeWindowId = resolveSecurityWindowIdentity({
        captureStore,
        sessionId,
        targetKey: cap.targetKey,
        targetLabel: cap.targetLabel,
        ...(liveFg ? { observedWindow: liveFg } : {}),
      })
      if (guardStore.hasSecurityUiCoverage?.(captureStore, sessionId, cap.targetKey, activeWindowId) !== true) {
        this.capabilities.delete(sessionId)
        return { ok: false, reason: 'stale_security' }
      }
    }
    return { ok: true, capability: cap }
  }

  /** Schedule an asynchronous background UIA security re-scan after a mutating pointer action to re-arm fast-path capabilities. */
  rearmAfterMutation(sessionId: SessionId, targetLabel?: string): void {
    if (this.disposed || this.deps.signal.aborted || this.deps.isHeld(sessionId) || this.deps.isUnavailable(sessionId)) return
    const epoch = this.rearmEpochs.get(sessionId) ?? 0
    this.clearRearmTimer(sessionId)
    const timer = setTimeout(() => {
      if (this.rearmTimers.get(sessionId) !== timer) return
      this.rearmTimers.delete(sessionId)
      if (this.disposed || this.deps.signal.aborted || this.deps.isHeld(sessionId) || this.deps.isUnavailable(sessionId)) return
      if ((this.rearmEpochs.get(sessionId) ?? 0) !== epoch) return
      const captureStore = this.deps.getCaptureStore()
      const guardStore = this.deps.getGuardStore()
      if (!captureStore || !guardStore) return
      const resolvedLabel = targetLabel ?? this.resolveDefaultTarget(sessionId, captureStore)
      if (!resolvedLabel || !this.hasControlGrant(sessionId, resolvedLabel)) return
      const sessionSignal = this.deps.consent.getSessionSignal(sessionId)
      scheduleBackgroundSecurityUiScan({
        backend: this.deps.resolveBackend(),
        captureStore,
        guardStore,
        sessionId,
        targetLabel: resolvedLabel,
        signal: AbortSignal.any([this.deps.signal, sessionSignal]),
        ...(this.deps.logger ? { logger: this.deps.logger } : {}),
        onScanned: (sid, label) => {
          if (this.disposed || (this.rearmEpochs.get(sid) ?? 0) !== epoch) return
          this.prepare(sid, { targetLabel: label })
        },
      })
    }, 0)
    timer.unref()
    this.rearmTimers.set(sessionId, timer)
  }

  /**
   * Asynchronous Control Plane prewarm triggered on call connect, speech start, foreground switch,
   * or post-verification visual change: warms worker, requests CoDrive lease, fetches UIA tree,
   * schedules background security scan, and arms a fresh {@link PreparedControlCapability}.
   */
  prewarm(
    sessionId: SessionId,
    options: {
      readonly onInspected?: (inspected: import('./types.ts').ScreenInspectionResult) => void
      readonly targetLabel?: string
    } = {},
  ): void {
    if (this.disposed || this.deps.signal.aborted || this.deps.isHeld(sessionId) || this.deps.isUnavailable(sessionId)) return
    const backend: ObservationBackend & Partial<ExtendedObservationBackend> = this.deps.resolveBackend()
    try {
      backend.warmWorker?.()
    } catch (error: unknown) {
      reportObservationUnexpectedFallback('Skydive worker prewarm', error, 'process')
    }
    this.deps.beginTakeoverLease?.(sessionId)
    const controlTargets = this.deps.consent.activeTargets(sessionId, 'control')
    const observeTargets = this.deps.consent.activeTargets(sessionId, 'observe')
    if (controlTargets.length > 0 || observeTargets.length > 0) {
      this.deps.snapLiveVision?.(sessionId)
    }
    const captureStore = this.deps.getCaptureStore()
    const guardStore = this.deps.getGuardStore()
    if (!captureStore || !guardStore) return
    const target = options.targetLabel ?? this.resolveDefaultTarget(sessionId, captureStore)
    if (!target || !this.hasControlGrant(sessionId, target)) return

    const targetKey = normalizeObservationTarget(target).key
    const cachedUi = captureStore.getUiTree(sessionId)
    const cachedGeo = captureStore.getGeometry(sessionId, targetKey)
    const geoAge = cachedGeo ? this.now() - Date.parse(cachedGeo.capturedAt) : Number.POSITIVE_INFINITY
    const uiFresh = cachedUi?.targetKey === targetKey && cachedUi.elementsById.size > 0
      && Number.isFinite(geoAge) && geoAge >= 0 && geoAge <= PREWARM_UI_CACHE_FRESH_MS
    if (uiFresh) {
      this.prepare(sessionId, { targetLabel: target })
      return
    }
    if (this.prewarmInFlight.has(sessionId)) return
    this.prewarmInFlight.add(sessionId)
    const sessionSignal = this.deps.consent.getSessionSignal(sessionId)
    const prewarmSignal = AbortSignal.any([this.deps.signal, sessionSignal, AbortSignal.timeout(PREWARM_UI_TIMEOUT_MS)])
    void backend.inspectScreen({ target, includeScreenshot: false, includeUiTree: true }, prewarmSignal)
      .then((inspected) => {
        if (this.deps.signal.aborted || this.deps.isUnavailable(sessionId) || !this.hasControlGrant(sessionId, target)) {
          return
        }
        if (normalizeObservationTarget(inspected.target).key !== targetKey) return
        options.onInspected?.(inspected)
        const scoped = scopeScreenInspection({
          targetLabel: target, includeUiTree: true, normalizedUiQuery: undefined, inspection: inspected,
        })
        if (!scoped.targetMismatch && scoped.sanitizedTree !== undefined) {
          const scannedWindow = scoped.scopedActiveWindow ?? inspected.activeWindow
          const scannedWindowId = resolveSecurityWindowIdentity({
            captureStore, sessionId, targetKey, targetLabel: target,
            ...pickDefined({ observedWindow: scannedWindow, uiTreeMeta: scoped.sanitizedTree }),
          })
          const mergedTree = inspected.securityUiOverflow?.length
            ? {
              ...scoped.sanitizedTree,
              elements: scoped.sanitizedTree.elements.concat(
                inspected.securityUiOverflow.slice(0, Math.max(0, MAX_CUA_ELEMENTS - scoped.sanitizedTree.elements.length)),
              ),
              truncated: inspected.securityUiComplete === true ? false : true,
            }
            : scoped.sanitizedTree
          recordInspectionSecurityGuards({
            guardStore, sessionId, targetKey, targetLabel: target, activeWindowId: scannedWindowId,
            ...pickDefined({
              sanitizedTree: mergedTree,
              ocrLines: inspected.ocrLines,
              activeWindow: scannedWindow,
              captureGeometry: inspected.captureGeometry ?? captureStore.getGeometry(sessionId, targetKey),
            }),
            targetMismatch: false, hasUiQuery: false,
          })
          this.prepare(sessionId, { targetLabel: target })
        } else {
          scheduleBackgroundSecurityUiScan({
            backend, captureStore, guardStore, sessionId, targetLabel: target,
            signal: AbortSignal.any([this.deps.signal, sessionSignal]),
            ...(this.deps.logger ? { logger: this.deps.logger } : {}),
            onScanned: (sid, label) => { if (!this.disposed) this.prepare(sid, { targetLabel: label }) },
          })
        }
      })
      .catch((error: unknown) => {
        if (!this.deps.signal.aborted) reportObservationUnexpectedFallback('Skydive UIA prewarm', error, 'process')
      })
      .finally(() => {
        this.prewarmInFlight.delete(sessionId)
      })
  }

  private resolveDefaultTarget(sessionId: SessionId, captureStore: ObservationCaptureStore): string | undefined {
    const granted = this.deps.consent.activeTargets(sessionId, 'control')
      .filter(target => this.deps.consent.hasSessionGrant(sessionId, 'control', target))
    const [first] = granted
    if (first === undefined) return undefined
    if (granted.length === 1) return first
    const fgWindow = captureStore.getLastWindows(sessionId).find(w => w.isForeground === true)
    if (fgWindow !== undefined) {
      const specific = granted.filter(
        target => parseScreenScope(target) === undefined && filterTargetWindows([fgWindow], target).length > 0,
      )
      const [matched] = specific
      if (matched !== undefined) return matched
    }
    return granted.find(target => parseScreenScope(target)?.kind === 'primary')
      ?? granted.find(target => parseScreenScope(target) !== undefined)
  }

  dispose(): void {
    this.disposed = true
    this.invalidateAll()
  }
}
