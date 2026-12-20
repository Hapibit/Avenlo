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
import { DEFAULT_SCREENSHOT_TIMEOUT_MS, type ExtendedObservationBackend } from './backend.ts'
import { createGatedDefaultBackend, maskBackendReadOnly } from './backend-gate.ts'
import { createLinuxObservationBackend } from './backend-linux.ts'
import { createMacOsObservationBackend } from './backend-macos.ts'
import { hasObserveConsentForTarget, ObservationConsentManager } from './consent.ts'
import { createSessionControlRedirectHandler, InFlightControlRedirector, isUserRedirectInboxMessage } from './in-flight-redirect.ts'
import { createLiveVisionDesktopPulse, hasSessionVisionConsent, LiveVisionStreamManager, resolveSessionVisionTarget } from './live-vision-stream.ts'
import { isPtcGuiAvailable, registerPtcGuiTool } from './ptc-gui-bridge.ts'
import { mountObservationRuntimeExtensions } from './runtime-extensions.ts'
import { cancelQueuedSkydive, installSkydivePolicy, isSkydiveReadOnly, isSkydiveTool, isSkydiveTurn, registerToolBatch } from './skydive-policy.ts'
import { buildObservationToolDefinitions } from './tools-schemas.ts'
import { ObservationUiRemote } from './remote.ts'
import { sanitizeFeatureSettingsPatch } from './remote-helpers.ts'
import { parseScreenScope } from './screen-target.ts'
import { ObservationSettingsStore, resolveFastControlSettings, resolveObservationFeatureSettings, type ObservationSettingsDocument } from './settings-store.ts'
import { SkydiveContinuousDriver } from './skydive-continuous-driver.ts'
import { createDirectSkydiveRunner, dispatchDirectNamedTargetClick, dispatchOmniFastAction, mirrorInspectedWindowToCaptureStore } from './skydive-direct-reflex.ts'
import { captureSkydiveInitialFrame, SkydiveInitialFrameCache } from './skydive-initial-frame.ts'
import { SkydiveLineStream } from './skydive-line-stream.ts'
import type { SkydiveDispatchTimings } from './skydive-fast-input.ts'
import { createSkydiveThreePlaneRuntime, type SkydiveThreePlaneRuntime } from './skydive-three-plane.ts'
import { ObservationStateRegistry } from './state.ts'
import { ObservationController, ObservationExtensionHub, registerObservationTools } from './tools.ts'
import { OBSERVATION_MAX_BYTES, ObservationError, type DesktopPulseService, type ObservationBackend, type ObservationExtensionRegistry, type ObservationLimits } from './types.ts'
import { loadWin32DesktopCaptureFfi } from './win32-desktop-capture.ts'
import { resolveWin32FallbackScreenBounds } from './win32-fast-roi-diff.ts'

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
      readonly at: number
      readonly timings?: SkydiveDispatchTimings
    }): void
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
  let explicitControlDisabled = settingsStore.hasPersistedSettings() && !initialSettings.enableControl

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
  const directSkydiveSessions = new Set<SessionId>()
  const clearSessionObservationCaches = (sessionId: SessionId): void => {
    warmInitialFrameCache.invalidate(sessionId)
    const ctrl = controllerRef.current
    if (ctrl === undefined) return
    ctrl.clearSessionGeometry(sessionId); ctrl.clearSessionUiTree(sessionId)
    ctrl.clearSessionPasswordGuards(sessionId); ctrl.clearSessionR2SemanticGuards(sessionId); ctrl.clearSessionLastWindows(sessionId)
  }
  const clearAllObservationCaches = (): void => {
    warmInitialFrameCache.clear()
    controller.clearAllGeometry(); controller.clearAllUiTree(); controller.clearAllPasswordGuards()
    controller.clearAllR2SemanticGuards(); controller.clearAllLastWindows()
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
  const revokeSkydive = (id: SessionId) => {
    warmInitialFrameCache.invalidate(id); threePlaneRef.current?.invalidateSession(id); uiRemoteRef.current?.endCoDriveSession(id)
    continuousDriver.stop(id); lastAssistantTextBySession.delete(id)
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
    canSkydiveAutoAuthorize: skydiveControlAvailable,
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
      const mirrored = mirrorInspectedWindowToCaptureStore(controllerRef.current?.getCaptureStore(), sid, res, { backgroundOnly: true })
      if (mirrored.geometryInvalidated) {
        threePlaneRef.current?.capabilities.invalidate(sid)
      } else if (threePlaneRef.current?.capabilities.get(sid) !== undefined) {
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
  let activeLines: SkydiveLineStream | undefined
  const redirectInFlight = createSessionControlRedirectHandler({
    redirector,
    releaseModifiers: () => {
      const active: ObservationBackend & Partial<ExtendedObservationBackend> = resolveBackend()
      if (active.releaseModifiers !== undefined) {
        void active.releaseModifiers(lifetime.signal).catch((error: unknown) => {
          ctx.logger.debug('observation: releaseModifiers after redirect failed: %s', error)
        })
      }
    },
    publishCoDrivePaused: (sessionId, reason) => {
      uiRemoteRef.current?.publishCoDriveState({ active: false, sessionId, phase: 'paused', reason })
    },
    requestImmediateRefresh: (sessionId) => {
      liveVision.requestImmediateRefresh(sessionId)
    },
  })
  const redirectActiveControl: typeof redirectInFlight = (id, reason) => {
    threePlaneRef.current?.invalidateSession(id)
    if (reason === 'voice_barge_in') activeLines?.softInterrupt(id)
    else activeLines?.interrupt(id)
    continuousDriver.interruptPending(id)
    return redirectInFlight(id, reason)
  }
  const waitCoDriveReady = (id: SessionId, signal: AbortSignal) => {
    const ui = uiRemoteRef.current
    if (!ui || lifetime.signal.aborted) throw new ObservationError('CONTROL_DENIED', '桌面接管服务不可用，已停止输入。')
    return ui.waitCoDriveReady(id, signal)
  }
  const continuousDriverRef: { current: SkydiveContinuousDriver | undefined } = { current: undefined }
  const threePlane = createSkydiveThreePlaneRuntime({
    ctx, consent, states, redirector, resolveBackend, signal: lifetime.signal,
    getCaptureStore: () => controllerRef.current?.getCaptureStore(), getGuardStore: () => controllerRef.current?.getGuardStore(),
    getOcrProvider: () => extensions.getOcrProvider(), getUiRemote: () => uiRemoteRef.current,
    isHeld: id => continuousDriverRef.current?.isHeld(id) === true,
    isUnavailable: id => panicSilentActive || consent.isSkydiveAutoSuppressed(id) || !skydiveControlAvailable(),
    publishCoDrive: (ev) => { uiRemoteRef.current?.publishCoDriveState(ev) },
    snapLiveVision: (id) => { liveVision.requestImmediateRefresh(id) },
  })
  threePlaneRef.current = threePlane
  const continuousDriver = new SkydiveContinuousDriver({
    waitCoDriveReady, ctx, consent, redirector, resolveBackend,
    getCaptureStore: () => controllerRef.current?.getCaptureStore(),
    isPanicSilent: () => panicSilentActive, isSkydiveControlEnabled: skydiveControlAvailable,
    redirectControl: redirectActiveControl, snapLiveVision: (sid) => { liveVision.snapToActiveInterval(sid) },
    fastInput: threePlane.fastInput, capabilities: threePlane.capabilities,
  })
  continuousDriverRef.current = continuousDriver
  const lastAssistantTextBySession = new Map<SessionId, string>()
  ctx.get('systemPrompt')?.context({
    name: 'avenlo:skydive-continuous', order: 117, required: true, interpolate: false,
    text: ({ agent }) => (agent && isSkydiveTurn(agent) ? continuousDriver.buildSystemPromptGuidance(agent.session.id) : ''),
  })
  const runDirectSkydive = createDirectSkydiveRunner({
    findAgent: (sid) => {
      const a = ctx.get('agents')?.roots().find(root => root.session.id === sid)
      return a ? { isReadOnly: isSkydiveReadOnly(a), isSkydiveTurn: () => isSkydiveTurn(a) } : undefined
    },
    getCaptureStore: () => controllerRef.current?.getCaptureStore(),
    signal: lifetime.signal,
    isDryRunDefault: () => resolveFastControlSettings(currentSettingsDoc()).dryRunDefault,
    isContinuousRunning: sid => continuousDriver.isRunning(sid) || hasActiveVoiceCall(sid),
    beginCoDrive: (sid) => { uiRemoteRef.current?.beginCoDriveSession(sid) },
    endCoDrive: (sid) => { uiRemoteRef.current?.endCoDriveSession(sid) },
    baseDeps: {
      consent, resolveBackend, redirector, waitCoDriveReady,
      fastInput: threePlane.fastInput, capabilities: threePlane.capabilities,
      isHeld: id => continuousDriver.isHeld(id),
      isUnavailable: id => panicSilentActive || consent.isSkydiveAutoSuppressed(id) || !skydiveControlAvailable(),
      snapLiveVision: (id) => { liveVision.requestImmediateRefresh(id) },
      publishCoDrive: (ev) => { uiRemoteRef.current?.publishCoDriveState(ev) },
      getScreenBounds: (target) => {
        if (ctx.get('avenloObservationBackend') !== gatedDefaultBackend) return undefined
        const scope = parseScreenScope(target)
        if (scope === undefined) return undefined
        if (scope.kind === 'monitor') {
          return loadWin32DesktopCaptureFfi()?.getMonitorBoundsByIndex?.(scope.number)
        }
        const liveFfi = loadWin32DesktopCaptureFfi()
        if (scope.kind === 'primary' && liveFfi !== null) {
          const fgHwnd = liveFfi.getForegroundHwnd()
          const fgMonitor = fgHwnd !== undefined ? liveFfi.getMonitorBoundsForWindow?.(fgHwnd) : undefined
          if (fgMonitor !== undefined) return fgMonitor
        }
        return resolveWin32FallbackScreenBounds({ allMonitors: scope.kind === 'all' })
      },
    },
  })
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
    dispatchSkydiveReflexKey: async (sid, req) => {
      const agent = ctx.get('agents')?.roots().find(root => root.session.id === sid)
      if (!agent || lifetime.signal.aborted) return { handled: false, reason: 'control_stopped' }
      if (resolveFastControlSettings(currentSettingsDoc()).dryRunDefault || isSkydiveReadOnly(agent)) {
        return { handled: false, reason: 'read_only' }
      }
      const standalone = !isSkydiveTurn(agent) && !continuousDriver.isRunning(sid) && !hasActiveVoiceCall(sid)
      if (standalone) uiRemoteRef.current?.beginCoDriveSession(sid)
      try {
        return await continuousDriver.dispatchReflexKey(sid, req)
      } finally {
        if (standalone && !isSkydiveTurn(agent) && !redirector.isInFlight(sid)) uiRemoteRef.current?.endCoDriveSession(sid)
      }
    },
    dispatchSkydiveReflexTarget: (sid, req) => runDirectSkydive(sid, false, deps => dispatchDirectNamedTargetClick(deps, sid, req)),
    dispatchSkydiveOmniAction: (sid, req, opts) =>
      runDirectSkydive(sid, req.action === 'annotate', deps => dispatchOmniFastAction(deps, sid, req, opts)),
    speculateSkydiveTarget: (sid, req) => runDirectSkydive.speculate(sid, req),
    clearSkydiveSpeculation: (sid) => { runDirectSkydive.clearSpeculation(sid) },
    handleSkydivePlayControl: (sid, action) => continuousDriver.handlePlayControl(sid, action),
    startSkydiveContinuousPlay: (sid, goalText, gear) => { continuousDriver.startGoal(sid, goalText, gear === undefined ? {} : { gear }) },
    isSkydiveTerseSpeechActive: sid => continuousDriver.isTerseSpeechActive(sid),
    prewarmSkydivePerception: (sid) => { runDirectSkydive.prewarm(sid) },
    releaseSkydiveLease: (sid) => {
      runDirectSkydive.clearSpeculation(sid)
      continuousDriver.stop(sid); threePlane.invalidateSession(sid); uiRemoteRef.current?.endCoDriveSession(sid)
    },
    captureSkydiveInitialFrame: (sid, sig) => captureSkydiveInitialFrame({
      ctx, consent, states, resolveBackend, signal: lifetime.signal, warmCache: warmInitialFrameCache,
      getCaptureStore: () => controllerRef.current?.getCaptureStore(), getGuardStore: () => controllerRef.current?.getGuardStore(),
      getOcrProvider: () => extensions.getOcrProvider(), isPanicSilent: () => panicSilentActive,
      isPrivacyPaused: id => liveVision.isPrivacyPaused(id), isSkydiveControlEnabled: skydiveControlAvailable,
      onSecurityScanned: (id, targetLabel) => { threePlane.capabilities.prepare(id, { targetLabel }) },
    }, sid, sig),
    dispatchSkydiveDirectStream: async (sid, input, sig) => {
      const agent = ctx.get('agents')?.roots().find(root => root.session.id === sid)
      if (!agent || !activeLines || lifetime.signal.aborted) return { handled: false, reason: 'planner_unavailable' }
      const standalone = !isSkydiveTurn(agent) && !continuousDriver.isRunning(sid) && !hasActiveVoiceCall(sid)
      return activeLines.runDirect(agent, input, AbortSignal.any([lifetime.signal, sig]), {
        enterDirectTurn: (id) => { directSkydiveSessions.add(id); return () => { directSkydiveSessions.delete(id) } },
        captureInitialFrame: (id, s) => providedPulse.captureSkydiveInitialFrame?.(id, s) ?? Promise.resolve(undefined),
        ...(standalone
          ? {
            beginCoDrive: (id: SessionId) => uiRemoteRef.current?.beginCoDriveSession(id),
            endCoDrive: (id: SessionId) => uiRemoteRef.current?.endCoDriveSession(id),
          }
          : {}),
      })
    },
  })
  if (ctx.get('avenloDesktopPulse') === undefined) {
    ctx.provide('avenloDesktopPulse', providedPulse)
  }

  const currentSettingsDoc = () => (settingsStore.hasPersistedSettings() ? settingsStore.current() : initialSettings)
  const controller = new ObservationController(
    ctx, consent, states, resolveBackend, extensions,
    () => resolveFastControlSettings(currentSettingsDoc()), redirector,
    { isHeld: id => continuousDriver.isHeld(id), waitCoDriveReady },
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
    applyControlEnabledSync: (enabled) => { controlEnabled = enabled; explicitControlDisabled = !enabled; refreshToolsRef.current?.() },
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
        ctx.get('avenloSkydiveTurns')?.has(id) || continuousDriver.isRunning(id) || redirector.isInFlight(id))) {
        uiRemoteRef.current?.publishCoDriveState({
          active: false,
          sessionId: '',
          phase: 'paused',
          reason: 'disabled',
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
      threePlane.invalidateAll(); clearAllObservationCaches(); liveVision.clearAll(); redirector.clearAll(); continuousDriver.clearAll()
    },
    onHibernate: () => {
      runtimeExtensions.hibernateOcr()
      gatedDefaultBackend.hibernate?.()
    },
    onCoDriveInterrupt: async () => {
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
      threePlane.invalidateSession(sessionId); activeLines?.interrupt(sessionId)
      if (continuousDriver.isRunning(sessionId)) continuousDriver.pauseForHuman(sessionId)
      redirector.redirect(sessionId, 'user_steer'); liveVision.requestImmediateRefresh(sessionId); return true
    },
    skillStore: () => extensions.getSkillStore(),
  })
  threePlane.attachUiRemote(uiRemoteRef.current)
  controller.setCoDrivePublisher((event) => {
    const features = resolveObservationFeatureSettings(currentSettingsDoc())
    if (!features.coDriveEnabled && event.active) return
    if (
      !features.spotlightEnabled
      && (event.targetRect !== undefined || event.point !== undefined || event.ripple !== undefined || event.pointerConfirmed)
    ) {
      const {
        targetRect: _omittedRect, point: _omittedPoint, ripple: _omittedRipple,
        pointerConfirmed: _omittedConfirmation, ...withoutSpotlight
      } = event
      uiRemoteRef.current?.publishCoDriveState(withoutSpotlight)
      return
    }
    uiRemoteRef.current?.publishCoDriveState(event)
  })

  ctx.on('session/event', (session, event) => {
    if (event.type === 'assistant/message') {
      if (!continuousDriver.isRunning(session.id) || !ctx.get('avenloSkydiveTurns')?.has(session.id)) return
      const text = event.data.message.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
      lastAssistantTextBySession.set(session.id, text)
      return
    }
    if ((event.type === 'tool/call' || event.type === 'tool/result') && ctx.get('avenloSkydiveTurns')?.has(session.id)) {
      continuousDriver.observeToolEvent(session.id, event)
      return
    }
    if (event.type === 'turn/end') {
      const skydiveActive = ctx.get('avenloSkydiveTurns')?.has(session.id) === true
      if (!skydiveActive && !continuousDriver.isRunning(session.id) && !hasActiveVoiceCall(session.id)) {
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
      if (continuousDriver.isRunning(session.id)) {
        continuousDriver.pauseForHuman(session.id)
      }
      const redirected = redirectActiveControl(session.id, 'user_steer')
      if (!redirected && liveVision.isActive(session.id)) {
        liveVision.requestImmediateRefresh(session.id)
      }
    }
  })

  ctx.on('avenlo/panic-silent', (silent) => {
    panicSilentActive = silent
    if (silent) {
      pendingInitialAmbient = false
      clearAmbientStartupTimer()
    }
    ambient.onPanicSilent(silent || normalSilent)
    liveVision.onPanicSilent(silent)
    if (!silent) {
      for (const id of trackedSessions) liveVision.syncSession(id)
      return
    }
    threePlane.invalidateAll(); redirector.clearAll(); continuousDriver.clearAll(); clearAllObservationCaches()
    uiRemoteRef.current?.publishCoDriveState({ active: false, sessionId: '', phase: 'paused', reason: 'panic' })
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
    }
    ambient.onPanicSilent(panicSilentActive || normalSilent)
  }, { global: true })

  cleanupRef.current = async () => {
    refreshToolsRef.current = undefined; pendingInitialAmbient = false; clearAmbientStartupTimer()
    unsubscribeLiveVision(); threePlane.dispose(); liveVision.dispose(); continuousDriver.clearAll()
    lastAssistantTextBySession.clear(); redirector.dispose(); runtimeExtensions.dispose()
    disposeLinuxAdapter(); disposeMacAdapter(); ambient.dispose(); clearAllObservationCaches()
    gatedDefaultBackend.dispose?.(); consent.dispose(); await states.dispose()
  }

  interface InstalledAgentBinding {
    disposeTools: () => void
    readonly disposeScopeEffect: () => Promise<void> | void
  }

  await ctx.inject(['agents', 'tools'], async (scope) => {
    const installed = new Map<Agent, InstalledAgentBinding>()
    const lines = new SkydiveLineStream(consent, redirector, controller, agent =>
      process.platform === 'win32' && !lifetime.signal.aborted && skydiveControlAvailable() && !continuousDriver.isHeld(agent.session.id)
      && !isSkydiveReadOnly(agent) && !resolveFastControlSettings(currentSettingsDoc()).dryRunDefault)
    activeLines = lines
    scope.effect(() => () => {
      if (activeLines === lines) activeLines = undefined
      lines.dispose()
    })
    const registerAgentObservationBundle = (agent: Agent): () => void => {
      if (isSkydiveTurn(agent)) {
        // A desktop-only request cannot call the deferred-tool catalog to find its mouse.
        const defs = buildObservationToolDefinitions(agent, controller, lifetime.signal, lines)
        return registerToolBatch(defs.filter(t => isSkydiveTool(t.name)), tool => agent.ctx.tools.register(tool))
      }
      const disposeBase = registerObservationTools(agent, controller, lifetime.signal)
      const disposePtc = isPtcGuiAvailable(agent.ctx)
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
      agent => !continuousDriver.isHeld(agent.session.id) && skydiveControlAvailable(),
      refreshAgent,
      (agent, isNewTurn, continuationId) => {
        if (isNewTurn && !continuationId) consent.clearSkydiveAutoSuppression(agent.session.id)
        if (isNewTurn || continuationId) continuousDriver.beginTurn(agent.session.id, continuationId)
        if (!continuousDriver.isHeld(agent.session.id) && skydiveControlAvailable()) {
          uiRemoteRef.current?.beginCoDriveSession(agent.session.id)
          // Overlap process startup with the first model request. A real call still checks
          // consent, cancellation and the current foreground target at dispatch.
          if (isNewTurn && !continuationId && process.platform === 'win32'
            && resolveBackend() === gatedDefaultBackend && !isSkydiveReadOnly(agent)
            && !resolveFastControlSettings(currentSettingsDoc()).dryRunDefault) {
            try { gatedDefaultBackend.warmWorker?.() } catch (error) {
              ctx.logger.debug('observation: worker warmup unavailable (%s)', error instanceof Error ? error.name : typeof error)
            }
          }
        }
      },
      (agent, completed) => {
        const id = agent.session.id
        const lastText = lastAssistantTextBySession.get(id) ?? ''
        lastAssistantTextBySession.delete(id)
        if (completed && continuousDriver.onTurnCompleted(id, lastText)) return
        // A user pause retains the goal for an explicit resume, never for automatic replay.
        if (!completed && !continuousDriver.isHeld(id)) continuousDriver.stop(id)
        if (!hasActiveVoiceCall(id)) {
          threePlane.invalidateSession(id)
          uiRemoteRef.current?.endCoDriveSession(id)
        }
      },
      lines,
      directSkydiveSessions,
    )
    refreshToolsRef.current = () => {
      for (const agent of installed.keys()) refreshAgent(agent)
    }

    const teardownAgent = async (agent: Agent): Promise<void> => {
      const id = agent.session.id
      threePlane.clearSession(id); continuousDriver.disposeSession(id); lastAssistantTextBySession.delete(id)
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
