/**
 * Avenlo computer observation plugin with split `observe` vs `control` consent,
 * hot-toggleable Tier-2 settings persistence, `win32` screenshot capture, and `pluginState` projection.
 */
import { existsSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-computer-use'
import type {} from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-questions'
import { AmbientSenseMonitor, DEFAULT_AMBIENT_POLL_MS } from './ambient-sense.ts'
import { DEFAULT_SCREENSHOT_TIMEOUT_MS, filterTargetWindows, type ExtendedObservationBackend } from './backend.ts'
import { createGatedDefaultBackend, maskBackendReadOnly } from './backend-gate.ts'
import { createLinuxObservationBackend } from './backend-linux.ts'
import { createMacOsObservationBackend } from './backend-macos.ts'
import { hasObserveConsentForTarget, ObservationConsentManager } from './consent.ts'
import { createSessionControlRedirectHandler, InFlightControlRedirector, isUserRedirectInboxMessage } from './in-flight-redirect.ts'
import { createLiveVisionDesktopPulse, hasSessionVisionConsent, LiveVisionStreamManager, resolveSessionVisionTarget } from './live-vision-stream.ts'
import { isPtcGuiAvailable, registerPtcGuiTool } from './ptc-gui-bridge.ts'
import { mountObservationRuntimeExtensions } from './runtime-extensions.ts'
import { cancelQueuedSkydive, createSkydiveTraceRecorders, installSkydivePolicy, isSkydiveReadOnly, isSkydiveTool, isSkydiveTurn, registerToolBatch } from './skydive-policy.ts'
import { buildObservationToolDefinitions } from './tools-schemas.ts'
import { ObservationUiRemote } from './remote.ts'
import { sanitizeFeatureSettingsPatch } from './remote-helpers.ts'
import { parseScreenScope } from './screen-target.ts'
import { ObservationSettingsStore, resolveFastControlSettings, resolveObservationFeatureSettings, type ObservationSettingsDocument } from './settings-store.ts'
import { captureSkydiveInitialFrame, SkydiveInitialFrameCache } from './skydive-initial-frame.ts'
import type { SkydiveDispatchTimings } from './skydive-fast-input.ts'
import { executeSkydiveReflexDispatch } from './skydive-reflex-dispatch.ts'
import { createSkydiveThreePlaneRuntime, type SkydiveThreePlaneRuntime } from './skydive-three-plane.ts'
import { ObservationStateRegistry } from './state.ts'
import { ObservationController, ObservationExtensionHub, registerObservationTools } from './tools.ts'
import { OBSERVATION_MAX_BYTES, ObservationError, type CoDriveEvent, type DesktopPulseService, type ObservationBackend, type ObservationExtensionRegistry, type ObservationLimits, type SkydiveSpeedGear } from './types.ts'
import { SkydiveTraceWriter, type SkydiveTraceEvent } from './skydive-trace.ts'
import { SkydiveControlKernel } from './skydive-control-kernel.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional host capability seam overriding the default local read-only desktop inspector. */
    avenloObservationBackend: ObservationBackend
    /** Read-only L0 desktop pulse and Tier-1 consented MAD watch buffer service. */
    avenloDesktopPulse: DesktopPulseService
    /** Disjoint extension registry allowing downstream modules (OCR, CDP, Grounder, L1, Skills) to mount cleanly. */
    avenloObservationExtensions: ObservationExtensionRegistry
  }
  interface Events {
    /**
     * The first foreground input in a Skydive tool call was acknowledged by the backend.
     * @mode emit
     * @param payload - In-process correlation only. No coordinates, text or window data.
     */
    'avenlo/skydive-input-ack'(payload: {
      readonly sessionId: string
      readonly callId: string
      readonly requestId?: string
      readonly source?: 'voice-reflex' | 'omni' | 'model-tool'
      readonly at: number
      readonly timings?: SkydiveDispatchTimings
    }): void
    /**
     * Structured desensitized Skydive trace event persisted to JSONL under `$DSH_HOME/logs/skydive-trace/`.
     * @mode emit
     * @param payload - Desensitized lifecycle timing, route, focus, and verification metadata.
     */
    'avenlo/skydive-trace'(payload: SkydiveTraceEvent): void
    /**
     * Global emergency silence transition notification.
     * @mode emit
     * @param silent - Immediately revokes all observation and control grants across sessions when `true`.
     */
    'avenlo/panic-silent'(silent: boolean): void
    /**
     * Global normal silence toggle notification from companion/pet silence controls.
     * @mode emit
     * @param silent - Pauses L0 ambient sensing when `true` and resumes foreground polling when `false`.
     */
    'avenlo/silent-changed'(silent: boolean): void
    /**
     * Broadcast when per-session `observe`/`control` consent grants change, are revoked,
     * or `controlGeneration` advances. Payload contains only sanitized identifiers and reason.
     * @mode emit
     * @param payload - Root session identifier, monotonic control generation, and change reason.
     */
    'avenlo/observation-consent-changed'(payload: {
      readonly sessionId: string
      readonly controlGeneration: number
      readonly reason: string
    }): void
  }
}

export * from './public-exports.ts'

/** Validated deployment configuration for `@deepseek-ai/dsh-avenlo-observation`. */
export interface Config extends ObservationLimits {}

/** Schemastery schema validating `@deepseek-ai/dsh-avenlo-observation` configuration fields. */
export const Config: z<Config> = z.object({
  windowListLimit: z.number().step(1).min(1).max(100).default(30),
  commandTimeoutMs: z.number().step(1).min(500).max(30_000).default(5000),
  screenshotTimeoutMs: z.number().step(1).min(500).max(30_000).default(DEFAULT_SCREENSHOT_TIMEOUT_MS),
  maxStateBytes: z.number().step(1).min(512).max(OBSERVATION_MAX_BYTES).default(OBSERVATION_MAX_BYTES),
  enableControl: z.boolean().default(true),
  ambientEnabled: z.boolean().default(false),
  ambientIntervalMs: z.number().step(1).min(5_000).max(120_000).default(DEFAULT_AMBIENT_POLL_MS),
})

/** Cordis plugin name. */
export const name = 'avenlo-observation'

/** Required Host services injected before activation. */
export const inject = ['pluginState']

/**
 * Mount computer observation tools on root Agents, two-tier user consent, `turn/end` (`aborted`) control revocation,
 * `ObservationUiRemote`, settings persistence, and session-scoped `pluginState` projection.
 * @param ctx - Host plugin fiber context.
 * @param config - Validated observation limits and timeouts.
 * @returns Completion once live Agent listeners and tool registrations are installed.
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const lifetime = new AbortController()
  const cleanupRef: { current: (() => Promise<void>) | undefined } = { current: undefined }
  ctx.effect(() => async () => {
    lifetime.abort(new ObservationError('CONSENT_UNAVAILABLE', 'avenlo-observation disposed'))
    await cleanupRef.current?.()
  })

  const settingsStore = new ObservationSettingsStore()
  const bootDefaults = { enableControl: config.enableControl ?? true, ambientEnabled: config.ambientEnabled ?? false }
  const initialSettings: ObservationSettingsDocument = existsSync(settingsStore.filePath())
    ? await settingsStore.load(bootDefaults)
    : settingsStore.seedDefaults(bootDefaults)
  if (lifetime.signal.aborted) return

  let controlEnabled = initialSettings.enableControl
  let explicitControlDisabled = !initialSettings.enableControl

  const trackedSessions = new Set<SessionId>()
  const consentRef: { current: ObservationConsentManager | undefined } = { current: undefined }
  const controllerRef: { current: ObservationController | undefined } = { current: undefined }
  const refreshToolsRef: { current: (() => void) | undefined } = { current: undefined }

  const states = new ObservationStateRegistry(ctx, config.maxStateBytes ?? OBSERVATION_MAX_BYTES, (sessionId) => {
    trackedSessions.add(sessionId)
    if (states.current(sessionId) === null) controllerRef.current?.clearSessionGeometry(sessionId)
    consentRef.current?.notify(sessionId)
  })
  const warmInitialFrameCache = new SkydiveInitialFrameCache()
  const skydiveTrace = new SkydiveTraceWriter({
    onDebug: (event) => {
      ctx.logger.debug('skydive-trace %s', JSON.stringify(event))
    },
  })
  ctx.effect(() => ctx.on('avenlo/skydive-trace', (event) => {
    skydiveTrace.write(event)
  }))
  ctx.effect(() => ctx.on('avenlo/skydive-input-ack', (payload) => {
    if (payload.source === 'voice-reflex') return
    const traceId = skydiveTrace.getActiveTraceId(payload.sessionId)
    if (!traceId) return
    const nativeDur = payload.timings?.native_input_ack_at !== undefined && payload.timings.native_dispatch_start_at !== undefined
      ? Math.max(0, Math.round((payload.timings.native_input_ack_at - payload.timings.native_dispatch_start_at) * 100) / 100)
      : undefined
    skydiveTrace.write({
      traceId,
      sessionId: payload.sessionId,
      callId: payload.callId,
      stage: 'input_ack',
      ts: payload.at,
      ...(nativeDur === undefined ? {} : { durationMs: nativeDur }),
    })
  }))
  ctx.effect(() => async () => {
    await skydiveTrace.flush()
  })
  ctx.effect(() => ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    const src = message.source as Record<string, unknown> | undefined
    if (src?.skydive === true && typeof src.traceId === 'string') skydiveTrace.setActiveTraceId(agent.session.id, src.traceId)
  }, { global: true }))
  ctx.effect(() => ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    skydiveTrace.recordAssistantStream(agent.session.id, frame)
  }))
  ctx.effect(() => ctx.on('session/event', (session, event) => {
    const traceId = skydiveTrace.getActiveTraceId(session.id)
    if (!traceId) return
    if (event.type === 'tool/call' && event.data.name.startsWith('avenlo_observe_')) {
      skydiveTrace.write({ traceId, sessionId: session.id, callId: event.data.callId, stage: 'tool_call', ts: event.time, action: event.data.name })
    } else if (event.type === 'turn/end') {
      const outcome = event.data.reason.kind === 'completed' ? 'succeeded' : 'interrupted'
      skydiveTrace.write({ traceId, sessionId: session.id, turn: event.data.turn, stage: 'turn_end', ts: event.time, outcome })
      skydiveTrace.clearActiveTraceId(session.id)
    }
  }, { global: true }))
  const kernel = new SkydiveControlKernel()
  kernel.setGlobalEnabled(controlEnabled)
  const skydiveSessions = new Set<SessionId>()
  const sessionHardRevokeAt = new Map<SessionId, number>()
  let globalHardRevokeAt = -1
  const sessionRevokeEpoch = new Map<SessionId, number>()
  let globalRevokeEpoch = 0
  const currentControlEpoch = (sid: SessionId): number => globalRevokeEpoch + (sessionRevokeEpoch.get(sid) ?? 0)
  const bumpSessionRevokeEpoch = (sid: SessionId): void => {
    sessionRevokeEpoch.set(sid, (sessionRevokeEpoch.get(sid) ?? 0) + 1)
  }
  const bumpGlobalRevokeEpoch = (): void => {
    globalRevokeEpoch += 1
  }
  const execTokens = new Map<SessionId, Set<symbol>>()
  const beginExec = (id: SessionId, fromSkydive = false): (() => void) => {
    if (fromSkydive) skydiveSessions.add(id)
    if (!skydiveSessions.has(id) && ctx.get('avenloSkydiveTurns')?.has(id) !== true) {
      return () => {}
    }
    const token = Symbol('exec')
    let set = execTokens.get(id)
    if (set === undefined) { set = new Set(); execTokens.set(id, set) }
    set.add(token)
    if (set.size === 1) kernel.send(id, { type: 'EXEC_BEGIN' })
    let released = false
    return () => {
      if (released) return
      released = true
      const cur = execTokens.get(id)
      if (cur === undefined || !cur.delete(token)) return
      if (cur.size === 0) { execTokens.delete(id); kernel.send(id, { type: 'EXEC_END' }) }
    }
  }
  const publishKernelCoDrive: { current?: (event: CoDriveEvent) => void } = {}
  ctx.effect(() => kernel.subscribe((sessionId, snap) => {
    publishKernelCoDrive.current?.({
      active: snap.state === 'executing',
      sessionId,
      phase: snap.state === 'executing' ? 'spotlight' : 'paused',
      controlState: snap.state,
    })
  }))
  const clearSessionObservationCaches = (sessionId: SessionId): void => {
    warmInitialFrameCache.invalidate(sessionId)
    const ctrl = controllerRef.current
    if (ctrl === undefined) return
    ctrl.clearSessionGeometry(sessionId); ctrl.clearSessionUiTree(sessionId)
    ctrl.clearSessionLastWindows(sessionId); ctrl.clearSessionSecurityScans(sessionId)
  }
  const clearAllObservationCaches = (): void => {
    warmInitialFrameCache.clear()
    controller.clearAllGeometry(); controller.clearAllUiTree()
    controller.clearAllSecurityScans(); controller.clearAllLastWindows()
  }
  const ambientRef: { current: AmbientSenseMonitor | undefined } = { current: undefined }
  const liveVisionRef: { current: LiveVisionStreamManager | undefined } = { current: undefined }
  const uiRemoteRef: { current: ObservationUiRemote | undefined } = { current: undefined }
  const threePlaneRef: { current: SkydiveThreePlaneRuntime | undefined } = { current: undefined }
  const hasActiveVoiceCall = (id: SessionId): boolean => {
    const presence = (ctx as { get(k: string): { hasActiveCall?(sid?: string): boolean } | undefined }).get('avenloVoicePresence')
    return presence?.hasActiveCall?.(id) === true
  }
  const skydiveControlAvailable = () => !panicSilentActive && controlEnabled && resolveBackend().performAction !== undefined
  const canRestoreSkydiveControl = (sid: SessionId, startedAtMs?: number, controlEpoch?: number): boolean => {
    if (!skydiveControlAvailable()) return false
    if (controlEpoch !== undefined) return controlEpoch === currentControlEpoch(sid)
    const lastHardRevokeAt = Math.max(globalHardRevokeAt, sessionHardRevokeAt.get(sid) ?? -1)
    return startedAtMs === undefined || lastHardRevokeAt < startedAtMs
  }
  const warmDefaultSkydiveWorker = (): void => {
    if (process.platform !== 'win32' || resolveBackend() !== gatedDefaultBackend
      || resolveFastControlSettings(currentSettingsDoc()).dryRunDefault) return
    try { gatedDefaultBackend.warmWorker?.() } catch (e) { ctx.logger.debug('prewarm skipped: %s', e) }
  }
  const revokeSkydive = (id: SessionId) => {
    bumpSessionRevokeEpoch(id)
    warmInitialFrameCache.invalidate(id); threePlaneRef.current?.invalidateSession(id); uiRemoteRef.current?.endCoDriveSession(id)
    execTokens.delete(id); kernel.send(id, { type: 'HANGUP' })
    const owner = ctx.get('agents')?.roots().find(root => root.session.id === id)
    if (owner) cancelQueuedSkydive(owner)
  }
  const consent = new ObservationConsentManager(ctx, {
    onObserveCleared: (sessionId) => {
      revokeSkydive(sessionId); trackedSessions.add(sessionId); clearSessionObservationCaches(sessionId)
      ambientRef.current?.clearBufferedFrames(); liveVisionRef.current?.clearSession(sessionId)
      liveVisionRef.current?.syncSession(sessionId); states.clear(sessionId); uiRemoteRef.current?.notifySessionStatus(sessionId)
    },
    onControlCleared: (sessionId) => {
      revokeSkydive(sessionId)
      controllerRef.current?.clearSessionUiTree(sessionId)
      liveVisionRef.current?.syncSession(sessionId)
      uiRemoteRef.current?.notifySessionStatus(sessionId)
    },
    onStateChanged: (sessionId) => {
      trackedSessions.add(sessionId)
      liveVisionRef.current?.syncSession(sessionId)
      uiRemoteRef.current?.notifySessionStatus(sessionId)
    },
    canControl: skydiveControlAvailable,
  })
  consentRef.current = consent

  const extensions = new ObservationExtensionHub()
  if (ctx.get('avenloObservationExtensions') === undefined) {
    ctx.provide('avenloObservationExtensions', extensions)
  }
  const disposeMacAdapter = extensions.registerPlatformAdapter('darwin', opts => createMacOsObservationBackend(opts))
  const disposeLinuxAdapter = extensions.registerPlatformAdapter('linux', opts => createLinuxObservationBackend(opts))

  const gatedDefaultBackend = createGatedDefaultBackend({
    config,
    extensions,
    isControlEnabled: () => controlEnabled,
    resolveFastControl: () => resolveFastControlSettings(currentSettingsDoc()),
  })
  if (ctx.get('avenloObservationBackend') === undefined) {
    ctx.provide('avenloObservationBackend', gatedDefaultBackend)
  }
  const resolveBackend = (): ObservationBackend => {
    const active = ctx.get('avenloObservationBackend') ?? gatedDefaultBackend
    return active === gatedDefaultBackend || !explicitControlDisabled ? active : maskBackendReadOnly(active)
  }

  const ambient = new AmbientSenseMonitor({
    initialEnabled: false,
    pollIntervalMs: config.ambientIntervalMs ?? DEFAULT_AMBIENT_POLL_MS,
    resolveBackend,
    hasObserveConsent: (sessionId, target) => hasObserveConsentForTarget(consent, sessionId, target),
    activeConsentedTarget: () => {
      const roots = ctx.get('agents')?.roots() ?? []
      for (const root of roots) {
        const targets = consent.activeTargets(root.session.id, 'observe')
        if (targets[0] !== undefined) {
          return { sessionId: root.session.id, target: targets[0] }
        }
      }
      return undefined
    },
  })
  let pendingInitialAmbient = initialSettings.ambientEnabled
  let ambientStartupTimer: ReturnType<typeof setTimeout> | undefined
  const clearAmbientStartupTimer = (): void => {
    if (ambientStartupTimer !== undefined) {
      clearTimeout(ambientStartupTimer)
      ambientStartupTimer = undefined
    }
  }
  const flushInitialAmbient = (): void => {
    clearAmbientStartupTimer()
    if (!pendingInitialAmbient || lifetime.signal.aborted) return
    pendingInitialAmbient = false
    ambient.setEnabled(true)
  }
  if (pendingInitialAmbient) {
    ambientStartupTimer = setTimeout(flushInitialAmbient, 0)
    ambientStartupTimer.unref()
  }
  ambientRef.current = ambient
  let panicSilentActive = false
  let normalSilent = false
  const liveVision = new LiveVisionStreamManager({
    resolveBackend,
    hasObserveConsent: (sessionId, target) => hasSessionVisionConsent(consent, sessionId, target),
    hasVoiceWindowGrant: (sessionId, target) => consent.hasSessionGrant(sessionId, 'observe', target),
    resolvePrimaryTarget: sessionId => resolveSessionVisionTarget(consent, sessionId),
    isPanicSilent: () => panicSilentActive,
    onWindowInspected: (sid, res) => {
      if (threePlaneRef.current?.capabilities.get(sid) !== undefined) {
        threePlaneRef.current.capabilities.prepare(sid, { targetLabel: res.target })
      }
    },
  })
  liveVisionRef.current = liveVision
  const unsubscribeLiveVision = liveVision.subscribe((sessionId) => {
    uiRemoteRef.current?.notifySessionStatus(sessionId)
  })
  const redirector = new InFlightControlRedirector({
    onStateChange: (sessionId, inFlight) => {
      uiRemoteRef.current?.notifySessionStatus(sessionId)
      if (!inFlight) liveVision.snapToActiveInterval(sessionId)
    },
  })
  const currentSettingsDoc = () => (settingsStore.hasPersistedSettings() ? settingsStore.current() : initialSettings)
  const isSkydiveSession = (sessionId: string): boolean => {
    if (sessionId.length === 0) return false
    const sid = SessionId(sessionId)
    return ctx.get('avenloSkydiveTurns')?.has(sid) === true || hasActiveVoiceCall(sid)
  }
  const publishGatedCoDrive = (event: CoDriveEvent): void => {
    const features = resolveObservationFeatureSettings(currentSettingsDoc())
    if (!features.coDriveEnabled && event.active) return
    const stampedEvent: CoDriveEvent = event.active
      && event.phase === 'spotlight'
      && event.mode !== 'dry_run'
      && event.annotation === undefined
      && event.requireConfirmedPointer === undefined
      && isSkydiveSession(event.sessionId)
      ? { ...event, requireConfirmedPointer: true }
      : event
    const resolvedControlState = stampedEvent.sessionId
      ? kernel.stateOf(SessionId(stampedEvent.sessionId))
      : (stampedEvent.controlState ?? (
        stampedEvent.reason === 'panic' ? 'revoked'
          : stampedEvent.reason === 'disabled' ? 'off'
            : (controlEnabled ? 'idle' : 'off')
      ))
    const eventWithState: CoDriveEvent = { ...stampedEvent, controlState: resolvedControlState }
    if (
      !features.spotlightEnabled
      && (eventWithState.targetRect !== undefined
        || eventWithState.point !== undefined
        || eventWithState.ripple !== undefined
        || eventWithState.pointerConfirmed
        || eventWithState.annotation !== undefined)
    ) {
      const {
        targetRect: _omittedRect, point: _omittedPoint, ripple: _omittedRipple,
        pointerConfirmed: _omittedConfirmation, annotation: _omittedAnnotation, ...withoutSpotlight
      } = eventWithState
      uiRemoteRef.current?.publishCoDriveState(withoutSpotlight)
      return
    }
    uiRemoteRef.current?.publishCoDriveState(eventWithState)
  }
  const redirectInFlight = createSessionControlRedirectHandler({
    redirector,
    releaseModifiers: () => {
      if (!Array.from(trackedSessions).some(id => redirector.hasUnsettledInput(id))) return
      const active: ObservationBackend & Partial<ExtendedObservationBackend> = resolveBackend()
      if (active.releaseModifiers !== undefined) {
        void active.releaseModifiers(lifetime.signal).catch((error: unknown) => {
          ctx.logger.debug('observation: releaseModifiers after redirect failed: %s', error)
        })
      }
    },
    publishCoDrivePaused: (sessionId, reason) => {
      publishGatedCoDrive({ active: false, sessionId, phase: 'paused', reason })
    },
    requestImmediateRefresh: (sessionId) => {
      liveVision.requestImmediateRefresh(sessionId)
    },
  })
  const redirectActiveControl: typeof redirectInFlight = (id, reason) => {
    threePlaneRef.current?.invalidateSession(id)
    return redirectInFlight(id, reason)
  }
  const waitCoDriveReady = (id: SessionId, signal: AbortSignal) => {
    const ui = uiRemoteRef.current
    if (!ui || lifetime.signal.aborted) throw new ObservationError('CONTROL_DENIED', '桌面接管服务不可用，已停止输入。')
    return ui.waitCoDriveReady(id, signal)
  }
  const { writeVerifyTrace, writeFocusLost, writeFgSample } = createSkydiveTraceRecorders(skydiveTrace)
  const isSkydiveUnavailable = (id: SessionId) => {
    const st = kernel.stateOf(id)
    return panicSilentActive || !skydiveControlAvailable() || st === 'revoked' || st === 'off'
  }
  const threePlane = createSkydiveThreePlaneRuntime({
    ctx, consent, states, redirector, resolveBackend, signal: lifetime.signal,
    getCaptureStore: () => controllerRef.current?.getCaptureStore(), getGuardStore: () => controllerRef.current?.getGuardStore(),
    getOcrProvider: () => extensions.getOcrProvider(), getUiRemote: () => uiRemoteRef.current,
    isHeld: id => !kernel.canExecute(id), isUnavailable: isSkydiveUnavailable,
    skipSecurityUiCoverage: true, onExecBegin: beginExec, getSpeedGear: (sid: SessionId) => kernel.speedGearOf(sid),
    publishCoDrive: publishGatedCoDrive, snapLiveVision: (id) => { liveVision.requestImmediateRefresh(id) },
    onForegroundSample: writeFgSample, onVerifyTrace: writeVerifyTrace, onFocusLost: writeFocusLost,
  })
  threePlaneRef.current = threePlane
  const resolveReflexTarget = (sid: SessionId): string | undefined => {
    const granted = consent.activeTargets(sid, 'control').filter(t => consent.hasSessionGrant(sid, 'control', t))
    if (granted.length === 0) return undefined
    if (granted.length === 1) return granted[0]
    const fg = controllerRef.current?.getCaptureStore().getLastWindows(sid).find(w => w.isForeground === true)
    if (fg) {
      const hit = granted.find(t => parseScreenScope(t) === undefined && filterTargetWindows([fg], t).length > 0)
      if (hit) return hit
    }
    return granted.find(t => parseScreenScope(t)?.kind === 'primary') ?? granted.find(t => parseScreenScope(t) !== undefined)
  }
  const providedPulse: DesktopPulseService = createLiveVisionDesktopPulse({
    ambient, liveVision, hasVisionConsent: (sessionId, target) => hasSessionVisionConsent(consent, sessionId, target),
    isPanicSilent: () => panicSilentActive,
    setAmbientEnabled: (enabled: boolean) => {
      pendingInitialAmbient = false
      clearAmbientStartupTimer()
      const synced = uiRemoteRef.current?.setAmbientEnabledFromPulse(enabled)
      if (synced !== undefined) return synced
      const next = ambient.setEnabled(enabled)
      void settingsStore.update({ ambientEnabled: enabled }).catch((error: unknown) => {
        ctx.logger.debug('ambientEnabled persistence skipped: %s', error instanceof Error ? error.message : String(error))
      })
      return next
    },
    redirectControl: redirectActiveControl,
    dispatchSkydiveReflexKey: (sid, req, signal) => executeSkydiveReflexDispatch({
      findAgent: id => ctx.get('agents')?.roots().find(root => root.session.id === id),
      isLifetimeAborted: () => lifetime.signal.aborted, isSkydiveUnavailable,
      isDryRunDefault: () => resolveFastControlSettings(currentSettingsDoc()).dryRunDefault,
      hasActiveVoiceCall, resolveReflexTarget, resolveBackend,
      getCaptureStore: () => controllerRef.current?.getCaptureStore(),
      getUiRemote: () => uiRemoteRef.current,
      consent, kernel, redirector, threePlane, trace: skydiveTrace, beginExec: id => beginExec(id, true),
    }, sid, req, signal),
    handleSkydivePlayControl: (sid, action) => {
      const gear = kernel.speedGearOf(sid)
      const granted = consent.activeTargets(sid, 'control').length > 0
      if (action === 'pause' || action === 'stop') {
        const redirected = redirectActiveControl(sid, 'voice_barge_in')
        if (!redirected && !granted && !kernel.isPaused(sid) && !ctx.get('avenloSkydiveTurns')?.has(sid)) {
          return { handled: false, phase: 'idle', gear }
        }
        if (action === 'stop') {
          sessionHardRevokeAt.set(sid, Date.now())
          const epochBefore = currentControlEpoch(sid)
          kernel.send(sid, { type: 'HANGUP' }); kernel.setSpeedGear(sid, 'normal'); consent.revokeControlSession(sid)
          if (currentControlEpoch(sid) === epochBefore) bumpSessionRevokeEpoch(sid)
          return { handled: true, phase: 'idle', gear: 'normal', spokenAck: '已停止自动操作。' }
        }
        kernel.send(sid, { type: 'USER_PAUSE' })
        return { handled: true, phase: 'paused_for_human', gear, spokenAck: '已暂停，你来操作。' }
      }
      if (!granted || isSkydiveUnavailable(sid)) {
        return { handled: false, phase: kernel.isPaused(sid) ? 'paused_for_human' : 'idle', gear }
      }
      if (action === 'faster' || action === 'slower') {
        const next: SkydiveSpeedGear = action === 'faster'
          ? (gear === 'normal' ? 'fast' : 'turbo')
          : (gear === 'turbo' ? 'fast' : 'normal')
        kernel.setSpeedGear(sid, next)
        return {
          handled: true, phase: kernel.isPaused(sid) ? 'paused_for_human' : 'idle', gear: next,
          spokenAck: action === 'faster' ? '已加快节奏。' : '已放慢节奏。',
        }
      }
      kernel.send(sid, { type: 'USER_RESUME' })
      liveVision.snapToActiveInterval(sid)
      return { handled: true, phase: 'running', gear, spokenAck: '好，我继续。' }
    },
    releaseSkydiveLease: (sid) => {
      kernel.setSpeedGear(sid, 'normal')
      controllerRef.current?.getCaptureStore().setWebRtcViewport(sid, null)
      const epochBefore = currentControlEpoch(sid)
      consent.revokeControlSession(sid)
      if (currentControlEpoch(sid) === epochBefore) revokeSkydive(sid)
    },
    setWebRtcViewport: (sid, viewport) => {
      controllerRef.current?.getCaptureStore().setWebRtcViewport(sid, viewport)
    },
    currentSkydiveControlEpoch: currentControlEpoch,
    beginSkydiveCall: (sid, startedAtMs) => {
      if (!canRestoreSkydiveControl(sid, startedAtMs)) return
      kernel.send(sid, { type: 'CALL_START' })
      if (!consent.hasSessionGrant(sid, 'control', 'screen')) consent.grantTarget(sid, 'control', 'screen')
      uiRemoteRef.current?.beginCoDriveSession(sid)
      warmDefaultSkydiveWorker()
      threePlane.capabilities.prepare(sid)
    },
    prewarmSkydivePerception: (sid) => {
      if (!skydiveControlAvailable() || !kernel.canExecute(sid)) return
      if (consent.hasSessionGrant(sid, 'control', 'screen')) uiRemoteRef.current?.beginCoDriveSession(sid)
      warmDefaultSkydiveWorker()
      threePlane.capabilities.prepare(sid)
    },
    isSkydiveTerseSpeechActive: sid => ctx.get('avenloSkydiveTurns')?.has(sid) === true
      || (skydiveSessions.has(sid) && kernel.canExecute(sid)),
    captureSkydiveInitialFrame: (sid, sig, traceId) => captureSkydiveInitialFrame({
      ctx, consent, states, resolveBackend, signal: lifetime.signal, warmCache: warmInitialFrameCache,
      getCaptureStore: () => controllerRef.current?.getCaptureStore(), getGuardStore: () => controllerRef.current?.getGuardStore(),
      getOcrProvider: () => extensions.getOcrProvider(), isPanicSilent: () => panicSilentActive,
      isPrivacyPaused: id => liveVision.isPrivacyPaused(id), isSkydiveControlEnabled: skydiveControlAvailable,
      onSecurityScanned: (id, targetLabel) => { threePlane.capabilities.prepare(id, { targetLabel }) },
    }, sid, sig).then((res) => {
      const resolvedTraceId = res !== undefined ? (traceId ?? skydiveTrace.getActiveTraceId(sid)) : undefined
      if (res !== undefined && resolvedTraceId) {
        skydiveTrace.write({ traceId: resolvedTraceId, sessionId: sid, stage: 'verify_result', ts: Date.now(), action: 'initial_frame', captureMs: res.captureMs })
      }
      return res
    }),
  })
  if (ctx.get('avenloDesktopPulse') === undefined) {
    ctx.provide('avenloDesktopPulse', providedPulse)
  }

  const controller = new ObservationController(
    ctx, consent, states, resolveBackend, extensions,
    () => resolveFastControlSettings(currentSettingsDoc()), redirector,
    {
      isHeld: id => !kernel.canExecute(id), waitCoDriveReady,
      onExecBegin: beginExec, getSpeedGear: (sid: SessionId) => kernel.speedGearOf(sid),
      onForegroundSample: writeFgSample, onVerifyTrace: writeVerifyTrace, onFocusLost: writeFocusLost,
    },
  )
  controller.setThreePlane(threePlane)
  controllerRef.current = controller

  const runtimeExtensions = mountObservationRuntimeExtensions({ ctx, extensions, consent, initialSettings, resolveBackend })

  const extractFeaturePatch = (doc: Partial<ObservationSettingsDocument>) => sanitizeFeatureSettingsPatch(doc, false)
  // Construction registers the owner-only `avenloObservation` Remote service on this fiber.
  uiRemoteRef.current = new ObservationUiRemote(ctx, consent, states, lifetime.signal, ambient, {
    isControlEnabled: () => {
      const active = ctx.get('avenloObservationBackend') ?? gatedDefaultBackend
      if (active === gatedDefaultBackend) return controlEnabled
      return !explicitControlDisabled && active.performAction !== undefined
    },
    applyControlEnabledSync: (enabled) => {
      controlEnabled = enabled; explicitControlDisabled = !enabled; kernel.setGlobalEnabled(enabled); refreshToolsRef.current?.()
    },
    persistControlEnabled: async (enabled) => { await settingsStore.update({ enableControl: enabled }) },
    persistAmbientEnabled: async (enabled) => { await settingsStore.update({ ambientEnabled: enabled }) },
    getFeatureSettings: () => extractFeaturePatch(currentSettingsDoc()),
    persistFeatureSettings: async (patch) => {
      const updatedDoc = await settingsStore.update(extractFeaturePatch(patch))
      const resolved = resolveObservationFeatureSettings(updatedDoc)
      runtimeExtensions.updateVisionGrounderConfig({
        groundingEndpoint: resolved.groundingEndpoint,
        groundingModel: resolved.groundingModel,
      })
      if (!resolved.coDriveEnabled && ![...trackedSessions].some(id =>
        ctx.get('avenloSkydiveTurns')?.has(id) || redirector.isInFlight(id))) {
        publishGatedCoDrive({
          active: false,
          sessionId: '',
          phase: 'paused',
          reason: 'disabled',
          controlState: 'off',
        })
      }
      return extractFeaturePatch(updatedDoc)
    },
    persistFastControlSettings: async (patch) => {
      const updatedDoc = await settingsStore.update(extractFeaturePatch(patch))
      return resolveFastControlSettings(updatedDoc)
    },
    trackedSessions: () => trackedSessions,
    isLiveVisionActive: sessionId => liveVision.isActive(sessionId),
    isInFlightControl: sessionId => redirector.isInFlight(sessionId),
    onGlobalRevoke: () => {
      globalHardRevokeAt = Date.now()
      bumpGlobalRevokeEpoch()
      threePlane.invalidateAll(); clearAllObservationCaches(); liveVision.clearAll(); redirector.clearAll()
      execTokens.clear(); kernel.panicSessions(trackedSessions)
    },
    onHibernate: () => {
      runtimeExtensions.hibernateOcr()
      gatedDefaultBackend.hibernate?.()
    },
    onCoDriveInterrupt: async (info) => {
      if (info.mode === 'hard_revoke') {
        if (info.sessionId) {
          const sid = SessionId(info.sessionId)
          sessionHardRevokeAt.set(sid, Date.now())
          bumpSessionRevokeEpoch(sid)
        } else {
          globalHardRevokeAt = Date.now()
          bumpGlobalRevokeEpoch()
        }
      }
      if (info.mode === 'hard_revoke' && info.reason === 'panic') {
        if (info.sessionId) { const sid = SessionId(info.sessionId); execTokens.delete(sid); kernel.send(sid, { type: 'PANIC' }) }
        else { execTokens.clear(); kernel.sendAll({ type: 'PANIC' }) }
        for (const r of ctx.get('agents')?.roots() ?? []) if (!info.sessionId || r.session.id === SessionId(info.sessionId)) cancelQueuedSkydive(r)
      }
      const active: ObservationBackend & Partial<ExtendedObservationBackend> = resolveBackend()
      if (active.releaseModifiers !== undefined) {
        const res = await active.releaseModifiers(lifetime.signal)
        return res.status === 'not_needed' ? 'not_needed' as const : res.released
      }
      return active.performAction === undefined ? 'not_needed' as const : false
    },
    shouldSoftYieldCoDrive: sessionId => ctx.get('avenloSkydiveTurns')?.has(sessionId) === true
      || hasActiveVoiceCall(sessionId),
    onCoDriveSoftYield: (sessionId) => {
      threePlane.invalidateSession(sessionId); kernel.send(sessionId, { type: 'HW_TAKEOVER' })
      redirector.redirect(sessionId, 'user_steer'); liveVision.requestImmediateRefresh(sessionId); return true
    },
    onCoDriveSubscriberChange: (count) => {
      kernel.sendAll(count === 0 ? { type: 'WS_LOST' } : { type: 'WS_RESTORED' })
    },
    skillStore: () => extensions.getSkillStore(),
  })
  threePlane.attachUiRemote(uiRemoteRef.current)
  controller.setCoDrivePublisher(publishGatedCoDrive)
  publishKernelCoDrive.current = publishGatedCoDrive

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') {
      const skydiveActive = ctx.get('avenloSkydiveTurns')?.has(session.id) === true
      if (!skydiveActive && !hasActiveVoiceCall(session.id) && kernel.stateOf(session.id) !== 'executing') {
        uiRemoteRef.current?.endCoDriveSession(session.id)
      }
      if (event.data.reason.kind === 'aborted') {
        if (skydiveActive) redirectActiveControl(session.id, 'voice_barge_in')
        else consent.revokeControlSession(session.id)
      }
      return
    }
    if (
      event.type === 'agent/inbox/spliced'
      && event.data.target === 'next-step'
      && event.data.inserted.some(isUserRedirectInboxMessage)
    ) {
      const redirected = redirectActiveControl(session.id, 'user_steer')
      if (!redirected && liveVision.isActive(session.id)) {
        liveVision.requestImmediateRefresh(session.id)
      }
    }
  })

  ctx.on('avenlo/panic-silent', (silent) => {
    panicSilentActive = silent
    if (silent) {
      globalHardRevokeAt = Date.now()
      bumpGlobalRevokeEpoch()
      pendingInitialAmbient = false
      clearAmbientStartupTimer()
    }
    ambient.onPanicSilent(silent || normalSilent)
    liveVision.onPanicSilent(silent)
    if (!silent) {
      for (const id of trackedSessions) liveVision.syncSession(id)
      return
    }
    threePlane.invalidateAll(); redirector.clearAll(); execTokens.clear()
    kernel.panicSessions(trackedSessions); clearAllObservationCaches()
    publishGatedCoDrive({ active: false, sessionId: '', phase: 'paused', reason: 'panic', controlState: 'revoked' })
    const active: ObservationBackend & Partial<ExtendedObservationBackend> = resolveBackend()
    if (active.releaseModifiers !== undefined) {
      void active.releaseModifiers(lifetime.signal).catch((error: unknown) => {
        ctx.logger.debug('observation: releaseModifiers after panic-silent failed: %s', error)
      })
    }
    const revoked = consent.revokeAllSessions()
    for (const id of new Set([...revoked, ...states.clearAll()])) {
      states.clear(id)
    }
  }, { global: true })

  ctx.on('avenlo/silent-changed', (silent) => {
    normalSilent = silent
    if (silent) {
      pendingInitialAmbient = false
      clearAmbientStartupTimer()
    } else if (panicSilentActive) {
      panicSilentActive = false
      liveVision.onPanicSilent(false)
      for (const id of trackedSessions) liveVision.syncSession(id)
    }
    ambient.onPanicSilent(panicSilentActive || normalSilent)
  }, { global: true })

  cleanupRef.current = async () => {
    refreshToolsRef.current = undefined; pendingInitialAmbient = false; clearAmbientStartupTimer()
    unsubscribeLiveVision(); threePlane.dispose(); liveVision.dispose(); execTokens.clear()
    sessionHardRevokeAt.clear(); sessionRevokeEpoch.clear(); kernel.clearAll()
    redirector.dispose(); runtimeExtensions.dispose()
    disposeLinuxAdapter(); disposeMacAdapter(); ambient.dispose(); clearAllObservationCaches()
    gatedDefaultBackend.dispose?.(); consent.dispose(); await states.dispose()
  }

  interface InstalledAgentBinding {
    disposeTools: () => void
    readonly disposeScopeEffect: () => Promise<void> | void
  }

  await ctx.inject(['agents', 'tools'], async (scope) => {
    const installed = new Map<Agent, InstalledAgentBinding>()
    const registerAgentObservationBundle = (agent: Agent): () => void => {
      if (isSkydiveTurn(agent)) {
        // A desktop-only request cannot call the deferred-tool catalog to find its mouse.
        const defs = buildObservationToolDefinitions(agent, controller, lifetime.signal)
        return registerToolBatch(defs.filter(t => isSkydiveTool(t.name)), tool => agent.ctx.tools.register(tool))
      }
      const disposeBase = registerObservationTools(agent, controller, lifetime.signal)
      const disposePtc = controller.supportsControlActions() && isPtcGuiAvailable(agent.ctx)
        ? registerPtcGuiTool(agent, controller, consent, lifetime.signal, {
          resolveBackend,
          isPanicSilent: () => panicSilentActive,
        })
        : undefined
      return () => {
        disposePtc?.()
        disposeBase()
      }
    }
    const refreshAgent = (agent: Agent): void => {
      const binding = installed.get(agent)
      if (!binding || lifetime.signal.aborted || scope.agents.get(agent.id) !== agent || !scope.agents.roots().includes(agent)) return
      binding.disposeTools()
      binding.disposeTools = registerAgentObservationBundle(agent)
    }
    installSkydivePolicy(
      scope,
      agent => kernel.canExecute(agent.session.id) && skydiveControlAvailable(),
      refreshAgent,
      (agent, isNewTurn, createdAtMs, controlEpoch) => {
        skydiveSessions.add(agent.session.id)
        if (
          (isNewTurn || kernel.stateOf(agent.session.id) === 'revoked')
          && canRestoreSkydiveControl(agent.session.id, createdAtMs, controlEpoch)
        ) {
          kernel.send(agent.session.id, { type: 'CALL_START' })
        }
        if (kernel.canExecute(agent.session.id) && skydiveControlAvailable()) {
          uiRemoteRef.current?.beginCoDriveSession(agent.session.id)
          // Overlap process startup with the first model request. A real call still checks
          // consent, cancellation and the current foreground target at dispatch.
          if (isNewTurn && process.platform === 'win32'
            && resolveBackend() === gatedDefaultBackend && !isSkydiveReadOnly(agent)
            && !resolveFastControlSettings(currentSettingsDoc()).dryRunDefault) {
            try { gatedDefaultBackend.warmWorker?.() } catch (error) {
              ctx.logger.debug('observation: worker warmup unavailable (%s)', error instanceof Error ? error.name : typeof error)
            }
          }
        }
      },
      (agent) => {
        const id = agent.session.id
        if (!hasActiveVoiceCall(id)) {
          threePlane.invalidateSession(id)
          if (kernel.stateOf(id) !== 'executing') uiRemoteRef.current?.endCoDriveSession(id)
        }
      },
      kernel,
    )
    refreshToolsRef.current = () => {
      for (const agent of installed.keys()) refreshAgent(agent)
    }

    const teardownAgent = async (agent: Agent): Promise<void> => {
      const id = agent.session.id
      threePlane.clearSession(id); execTokens.delete(id); skydiveSessions.delete(id)
      sessionHardRevokeAt.delete(id); sessionRevokeEpoch.delete(id); kernel.clearSession(id)
      const binding = installed.get(agent); installed.delete(agent); binding?.disposeTools()
      clearSessionObservationCaches(id); liveVision.clearSession(id); redirector.clearSession(id)
      consent.disposeSession(id); runtimeExtensions.clearBrowserSession(id); uiRemoteRef.current?.forgetSession(id)
      await states.detach(id); trackedSessions.delete(id)
    }

    const install = async (agent: Agent): Promise<void> => {
      flushInitialAmbient()
      if (installed.has(agent)) return
      if (!scope.agents.roots().includes(agent)) return
      trackedSessions.add(agent.session.id)
      const disposeTools = registerAgentObservationBundle(agent)
      const disposeScopeEffect = agent.ctx.effect(() => async () => {
        await teardownAgent(agent)
      }, 'avenlo-observation:session-domain')
      installed.set(agent, {
        disposeTools,
        disposeScopeEffect,
      })
      await states.attach(agent.session.id)
      if (!installed.has(agent) || scope.agents.get(agent.id) !== agent) {
        await teardownAgent(agent)
      }
    }

    scope.on('agent/created', async ({ agent }) => { await install(agent) })
    scope.on('agent/disposed', ({ agent }) => {
      void teardownAgent(agent)
    })
    scope.effect(() => async () => {
      refreshToolsRef.current = undefined
      const entries = [...installed.entries()]
      installed.clear(); clearAllObservationCaches()
      for (const [agent, binding] of entries) {
        const sid = agent.session.id
        threePlane.clearSession(sid); binding.disposeTools(); liveVision.clearSession(sid); redirector.clearSession(sid)
        consent.disposeSession(sid); runtimeExtensions.clearBrowserSession(sid); uiRemoteRef.current?.forgetSession(sid)
        trackedSessions.delete(sid)
      }
      await Promise.all(entries.map(async ([agent, binding]) => {
        await states.detach(agent.session.id)
        await binding.disposeScopeEffect()
      }))
    })

    for (const agent of scope.agents.list()) {
      await install(agent)
    }
  })
}

/** Cordis plugin definition for `@deepseek-ai/dsh-avenlo-observation`. */
export default { name, inject, Config, apply }
