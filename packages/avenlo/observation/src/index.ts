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
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-questions'
import {
  AmbientSenseMonitor,
  classifyForegroundSample,
  computeAdaptiveWatchDelayMs,
  computeLumaMadScore,
  DEFAULT_AMBIENT_POLL_MS,
  WATCH_BACKOFF_CAP_FLOOR_MS,
  WATCH_BACKOFF_DEEP_STATIC_TICKS,
  WATCH_BACKOFF_STATIC_TICKS,
  WATCH_DIFF_POLL_MS,
  WATCH_MAD_CAPTURE_THRESHOLD,
  WATCH_MAD_STATIC_THRESHOLD,
  WATCH_RING_CAPACITY,
  WATCH_THUMB_BYTES,
} from './ambient-sense.ts'
import type { AmbientSenseMonitorOptions } from './ambient-sense.ts'
import {
  ALLOWED_UIA_PATTERNS,
  assertWindowScopedHotkeyAllowed,
  buildPersistentPowerShellBootstrapScript,
  buildPowerShellScreenshotQuery,
  buildPowerShellUiTreeQuery,
  buildPowerShellWindowQuery,
  createLocalObservationBackend,
  DEFAULT_PERSISTENT_IDLE_MS,
  DEFAULT_SCREENSHOT_TIMEOUT_MS,
  filterTargetWindows,
  mapImageCoordsToScreen,
  MAX_SCREENSHOT_DIMENSION,
  MAX_SCREENSHOT_PNG_BYTES,
  MAX_UI_IDENTIFIER_CODEPOINTS,
  MAX_UI_TREE_DEPTH,
  MAX_UI_TREE_ELEMENTS,
  MAX_UI_TREE_VISITED,
  normalizeHotkeyVirtualKeys,
  normalizeSinglePressKey,
  normalizeWindowsSendKey,
  parsePowerShellFocusProbeJson,
  parsePowerShellScreenshotJson,
  parsePowerShellSenseJson,
  parsePowerShellUiTreeJson,
  parsePowerShellWatchThumbJson,
  parsePowerShellWindowsJson,
  PersistentPowerShellHost,
  summarizeTargetWindows,
  UI_TREE_TIMEOUT_MS,
} from './backend.ts'
import type {
  ParsedPowerShellScreenshot,
  PersistentPowerShellChild,
  PersistentPowerShellCommand,
  PersistentPowerShellHostOptions,
  PersistentPowerShellResponse,
} from './backend.ts'
import {
  assertLiveRootAgent,
  normalizeObservationTarget,
  ObservationConsentManager,
} from './consent.ts'
import { emitObservationConsentChanged } from './events.ts'
import type { ObservationConsentChangedPayload } from './events.ts'
import { parseScreenScope } from './screen-target.ts'
import { ObservationUiRemote } from './remote.ts'
import type { ObservationUiRemoteOptions } from './remote.ts'
import {
  OBSERVATION_SETTINGS_FORMAT,
  ObservationSettingsStore,
  parseObservationSettingsJson,
  resolveObservationSettingsPath,
} from './settings-store.ts'
import type {
  ObservationSettingsDefaults,
  ObservationSettingsDocument,
  ObservationSettingsStoreOptions,
} from './settings-store.ts'
import {
  fitObservationSnapshot,
  ObservationStateRegistry,
} from './state.ts'
import {
  OBSERVATION_TOOL_KEYWORDS,
  ObservationController,
  parseObservationAction,
  POST_ACTION_MAD_CHANGE_THRESHOLD,
  registerObservationTools,
} from './tools.ts'
import type {
  ObserveScreenResult,
  OptionalObservationToolDeferralService,
  RawActionInput,
} from './tools.ts'
import {
  CONTROL_ALLOW_ONCE_LABEL,
  CONTROL_ALLOW_SESSION_LABEL,
  DENY_LABEL,
  EPISTEMIC_NOTE,
  OBSERVATION_MAX_BYTES,
  OBSERVATION_STATE_DOMAIN,
  OBSERVE_ALLOW_ONCE_LABEL,
  OBSERVE_ALLOW_SESSION_LABEL,
  ObservationError,
  READ_ONLY_ACTION_ERROR_MESSAGE,
  toAbortedObservationError,
  UNTRUSTED_UI_WARNING,
} from './types.ts'
import type {
  AmbientActivityCategory,
  AmbientPauseReason,
  CaptureGeometry,
  ConsentTier,
  CoordinateSpace,
  DesktopPulseService,
  DesktopPulseSnapshot,
  FocusedElementProbe,
  HotkeyVirtualKey,
  InvokeElementPattern,
  LocalObservationBackendOptions,
  MouseButton,
  ObservationAction,
  ObservationActionScalar,
  ObservationBackend,
  ObservationControlReceipt,
  ObservationErrorCode,
  ObservationLimits,
  ObservationSettingsView,
  ObservationSnapshot,
  ObservationUiStatus,
  ObservedWindow,
  PostActionDiff,
  PostActionVerificationSource,
  RawForegroundSenseSample,
  RawWatchThumbnailSample,
  ScreenInspectionRequest,
  ScreenInspectionResult,
  UiAutomationPatternName,
  UiElementNode,
  UiTreeSnapshot,
  WatchBufferedFrame,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional host capability seam overriding the default local read-only desktop inspector. */
    avenloObservationBackend: ObservationBackend
    /** Read-only L0 desktop pulse and Tier-1 consented MAD watch buffer service. */
    avenloDesktopPulse: DesktopPulseService
  }
  interface Events {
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

export {
  ALLOWED_UIA_PATTERNS,
  AmbientSenseMonitor,
  assertLiveRootAgent,
  assertWindowScopedHotkeyAllowed,
  buildPersistentPowerShellBootstrapScript,
  buildPowerShellScreenshotQuery,
  buildPowerShellUiTreeQuery,
  buildPowerShellWindowQuery,
  classifyForegroundSample,
  computeAdaptiveWatchDelayMs,
  computeLumaMadScore,
  CONTROL_ALLOW_ONCE_LABEL,
  CONTROL_ALLOW_SESSION_LABEL,
  createLocalObservationBackend,
  DEFAULT_AMBIENT_POLL_MS,
  DEFAULT_PERSISTENT_IDLE_MS,
  DEFAULT_SCREENSHOT_TIMEOUT_MS,
  DENY_LABEL,
  emitObservationConsentChanged,
  EPISTEMIC_NOTE,
  filterTargetWindows,
  fitObservationSnapshot,
  mapImageCoordsToScreen,
  MAX_SCREENSHOT_DIMENSION,
  MAX_SCREENSHOT_PNG_BYTES,
  MAX_UI_IDENTIFIER_CODEPOINTS,
  MAX_UI_TREE_DEPTH,
  MAX_UI_TREE_ELEMENTS,
  MAX_UI_TREE_VISITED,
  normalizeHotkeyVirtualKeys,
  normalizeObservationTarget,
  normalizeSinglePressKey,
  normalizeWindowsSendKey,
  OBSERVATION_MAX_BYTES,
  OBSERVATION_SETTINGS_FORMAT,
  OBSERVATION_STATE_DOMAIN,
  OBSERVATION_TOOL_KEYWORDS,
  OBSERVE_ALLOW_ONCE_LABEL,
  OBSERVE_ALLOW_SESSION_LABEL,
  ObservationConsentManager,
  ObservationController,
  ObservationError,
  ObservationSettingsStore,
  ObservationStateRegistry,
  ObservationUiRemote,
  parseObservationAction,
  parseObservationSettingsJson,
  parsePowerShellFocusProbeJson,
  parsePowerShellScreenshotJson,
  parsePowerShellSenseJson,
  parsePowerShellUiTreeJson,
  parsePowerShellWatchThumbJson,
  parsePowerShellWindowsJson,
  PersistentPowerShellHost,
  POST_ACTION_MAD_CHANGE_THRESHOLD,
  READ_ONLY_ACTION_ERROR_MESSAGE,
  registerObservationTools,
  resolveObservationSettingsPath,
  summarizeTargetWindows,
  toAbortedObservationError,
  UI_TREE_TIMEOUT_MS,
  UNTRUSTED_UI_WARNING,
  WATCH_BACKOFF_CAP_FLOOR_MS,
  WATCH_BACKOFF_DEEP_STATIC_TICKS,
  WATCH_BACKOFF_STATIC_TICKS,
  WATCH_DIFF_POLL_MS,
  WATCH_MAD_CAPTURE_THRESHOLD,
  WATCH_MAD_STATIC_THRESHOLD,
  WATCH_RING_CAPACITY,
  WATCH_THUMB_BYTES,
}

export type {
  AmbientActivityCategory,
  AmbientPauseReason,
  AmbientSenseMonitorOptions,
  CaptureGeometry,
  ConsentTier,
  CoordinateSpace,
  DesktopPulseService,
  DesktopPulseSnapshot,
  FocusedElementProbe,
  HotkeyVirtualKey,
  InvokeElementPattern,
  LocalObservationBackendOptions,
  MouseButton,
  ObservationAction,
  ObservationActionScalar,
  ObservationBackend,
  ObservationConsentChangedPayload,
  ObservationControlReceipt,
  ObservationErrorCode,
  ObservationLimits,
  ObservationSettingsDefaults,
  ObservationSettingsDocument,
  ObservationSettingsStoreOptions,
  ObservationSettingsView,
  ObservationSnapshot,
  ObservationUiRemoteOptions,
  ObservationUiStatus,
  ObservedWindow,
  ObserveScreenResult,
  OptionalObservationToolDeferralService,
  ParsedPowerShellScreenshot,
  PersistentPowerShellChild,
  PersistentPowerShellCommand,
  PersistentPowerShellHostOptions,
  PersistentPowerShellResponse,
  PostActionDiff,
  PostActionVerificationSource,
  RawActionInput,
  RawForegroundSenseSample,
  RawWatchThumbnailSample,
  ScreenInspectionRequest,
  ScreenInspectionResult,
  UiAutomationPatternName,
  UiElementNode,
  UiTreeSnapshot,
  WatchBufferedFrame,
}

/** Validated deployment configuration for `@deepseek-ai/dsh-avenlo-observation`. */
export interface Config extends ObservationLimits {}

/** Schemastery schema validating `@deepseek-ai/dsh-avenlo-observation` configuration fields. */
export const Config: z<Config> = z.object({
  windowListLimit: z.number().step(1).min(1).max(100).default(30),
  commandTimeoutMs: z.number().step(1).min(500).max(30_000).default(5000),
  screenshotTimeoutMs: z.number().step(1).min(500).max(30_000).default(DEFAULT_SCREENSHOT_TIMEOUT_MS),
  maxStateBytes: z.number().step(1).min(512).max(OBSERVATION_MAX_BYTES).default(OBSERVATION_MAX_BYTES),
  enableControl: z.boolean().default(false),
  ambientEnabled: z.boolean().default(false),
  ambientIntervalMs: z.number().step(1).min(5_000).max(120_000).default(DEFAULT_AMBIENT_POLL_MS),
})

/**
 * Check whether a root session currently holds Tier-1 `observe` consent for `target`
 * (or any active observe grant/lease when `target` is omitted).
 * @param consent - Session consent manager to query.
 * @param sessionId - Root session identity.
 * @param target - Optional window selector or explicit screen scope.
 * @returns `true` when the requested observation scope is currently authorized.
 */
export function hasObserveConsentForTarget(
  consent: ObservationConsentManager,
  sessionId: SessionId,
  target: string | undefined,
): boolean {
  if (target === undefined) {
    return consent.activeTargets(sessionId, 'observe').length > 0
  }
  try {
    const normalized = normalizeObservationTarget(target)
    const screen = parseScreenScope(normalized.label)
    if (screen !== undefined) {
      return consent.hasSessionGrant(sessionId, 'observe', screen.label)
    }
    return consent.hasSessionGrant(sessionId, 'observe', normalized.label)
  } catch {
    return false
  }
}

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
  const initialSettings = existsSync(settingsStore.filePath())
    ? await settingsStore.load({
      enableControl: config.enableControl ?? false,
      ambientEnabled: config.ambientEnabled ?? false,
    })
    : {
      format: OBSERVATION_SETTINGS_FORMAT,
      enableControl: config.enableControl ?? false,
      ambientEnabled: config.ambientEnabled ?? false,
    }
  if (lifetime.signal.aborted) return

  let controlEnabled = initialSettings.enableControl
  let explicitControlDisabled = settingsStore.hasPersistedSettings() && !initialSettings.enableControl

  const trackedSessions = new Set<SessionId>()
  const consentRef: { current: ObservationConsentManager | undefined } = { current: undefined }
  const controllerRef: { current: ObservationController | undefined } = { current: undefined }
  const refreshToolsRef: { current: (() => void) | undefined } = { current: undefined }

  const states = new ObservationStateRegistry(
    ctx,
    config.maxStateBytes ?? OBSERVATION_MAX_BYTES,
    (sessionId) => {
      trackedSessions.add(sessionId)
      if (states.current(sessionId) === null) {
        controllerRef.current?.clearSessionGeometry(sessionId)
      }
      consentRef.current?.notify(sessionId)
    },
  )
  const ambientRef: { current: AmbientSenseMonitor | undefined } = { current: undefined }
  const consent = new ObservationConsentManager(ctx, {
    onObserveCleared: (sessionId) => {
      trackedSessions.add(sessionId)
      controllerRef.current?.clearSessionGeometry(sessionId)
      ambientRef.current?.clearBufferedFrames()
      states.clear(sessionId)
    },
    onStateChanged: (sessionId) => {
      trackedSessions.add(sessionId)
    },
  })
  consentRef.current = consent

  let defaultBackend: ObservationBackend | undefined
  const ensureDefaultBackend = (): ObservationBackend => {
    if (defaultBackend === undefined) {
      defaultBackend = createLocalObservationBackend({
        windowListLimit: config.windowListLimit ?? 30,
        commandTimeoutMs: config.commandTimeoutMs ?? 5000,
        screenshotTimeoutMs: config.screenshotTimeoutMs ?? DEFAULT_SCREENSHOT_TIMEOUT_MS,
        enableControl: () => controlEnabled,
      })
    }
    return defaultBackend
  }
  const gatedDefaultBackend: ObservationBackend = {
    listWindows: signal => ensureDefaultBackend().listWindows(signal),
    inspectScreen: (request, signal) => ensureDefaultBackend().inspectScreen(request, signal),
    senseForeground: signal => ensureDefaultBackend().senseForeground?.(signal) ?? Promise.resolve(null),
    sampleWatchThumbnail: (request, signal) =>
      ensureDefaultBackend().sampleWatchThumbnail?.(request, signal) ?? Promise.resolve(null),
    probeFocusedElement: (request, signal) =>
      ensureDefaultBackend().probeFocusedElement?.(request, signal) ?? Promise.resolve(null),
    dispose: () => {
      defaultBackend?.dispose?.()
      defaultBackend = undefined
    },
    get performAction() {
      return controlEnabled ? ensureDefaultBackend().performAction : undefined
    },
  }
  if (ctx.get('avenloObservationBackend') === undefined) {
    ctx.provide('avenloObservationBackend', gatedDefaultBackend)
  }
  const resolveBackend = (): ObservationBackend => {
    const active = ctx.get('avenloObservationBackend') ?? gatedDefaultBackend
    if (active === gatedDefaultBackend || !explicitControlDisabled) {
      return active
    }
    return {
      listWindows: signal => active.listWindows(signal),
      inspectScreen: (request, signal) => active.inspectScreen(request, signal),
      ...(active.senseForeground === undefined
        ? {}
        : { senseForeground: signal => active.senseForeground?.(signal) ?? Promise.resolve(null) }),
      ...(active.sampleWatchThumbnail === undefined
        ? {}
        : {
          sampleWatchThumbnail: (request, signal) =>
            active.sampleWatchThumbnail?.(request, signal) ?? Promise.resolve(null),
        }),
      ...(active.probeFocusedElement === undefined
        ? {}
        : {
          probeFocusedElement: (request, signal) =>
            active.probeFocusedElement?.(request, signal) ?? Promise.resolve(null),
        }),
      ...(active.dispose === undefined ? {} : { dispose: () => { active.dispose?.() } }),
    }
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
  const flushInitialAmbient = (): void => {
    if (ambientStartupTimer !== undefined) {
      clearTimeout(ambientStartupTimer)
      ambientStartupTimer = undefined
    }
    if (!pendingInitialAmbient || lifetime.signal.aborted) return
    pendingInitialAmbient = false
    ambient.setEnabled(true)
  }
  if (pendingInitialAmbient) {
    ambientStartupTimer = setTimeout(flushInitialAmbient, 0)
    ambientStartupTimer.unref()
  }
  ambientRef.current = ambient
  const uiRemoteRef: { current: ObservationUiRemote | undefined } = { current: undefined }
  const providedPulse: DesktopPulseService = {
    current: () => ambient.current(),
    subscribe: listener => ambient.subscribe(listener),
    isEnabled: () => ambient.isEnabled(),
    setEnabled: (enabled: boolean) => {
      pendingInitialAmbient = false
      if (ambientStartupTimer !== undefined) {
        clearTimeout(ambientStartupTimer)
        ambientStartupTimer = undefined
      }
      const synced = uiRemoteRef.current?.setAmbientEnabledFromPulse(enabled)
      if (synced !== undefined) return synced
      const next = ambient.setEnabled(enabled)
      void settingsStore.update({ ambientEnabled: enabled }).catch(() => { /* Keep runtime toggle responsive on disk error. */ })
      return next
    },
    peekWatchFrames: (sessionId, target) => ambient.peekWatchFrames(sessionId, target),
    captureWatchFrame: options => ambient.captureWatchFrame(options),
  }
  if (ctx.get('avenloDesktopPulse') === undefined) {
    ctx.provide('avenloDesktopPulse', providedPulse)
  }

  const controller = new ObservationController(
    ctx,
    consent,
    states,
    resolveBackend,
  )
  controllerRef.current = controller

  // Construction registers the owner-only `avenloObservation` Remote service on this fiber.
  uiRemoteRef.current = new ObservationUiRemote(ctx, consent, states, lifetime.signal, ambient, {
    isControlEnabled: () => {
      const active = ctx.get('avenloObservationBackend') ?? gatedDefaultBackend
      if (active === gatedDefaultBackend) return controlEnabled
      return !explicitControlDisabled && active.performAction !== undefined
    },
    applyControlEnabledSync: (enabled) => {
      controlEnabled = enabled
      explicitControlDisabled = !enabled
      refreshToolsRef.current?.()
    },
    persistControlEnabled: async (enabled) => {
      await settingsStore.update({ enableControl: enabled })
    },
    persistAmbientEnabled: async (enabled) => {
      await settingsStore.update({ ambientEnabled: enabled })
    },
    trackedSessions: () => trackedSessions,
    onGlobalRevoke: () => {
      controller.clearAllGeometry()
    },
  })

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end' && event.data.reason.kind === 'aborted') {
      consent.revokeControlSession(session.id)
    }
  })

  ctx.on('avenlo/panic-silent', (silent) => {
    if (silent) {
      pendingInitialAmbient = false
      if (ambientStartupTimer !== undefined) {
        clearTimeout(ambientStartupTimer)
        ambientStartupTimer = undefined
      }
    }
    ambient.onPanicSilent(silent)
    if (!silent) return
    controller.clearAllGeometry()
    const revoked = consent.revokeAllSessions()
    for (const id of new Set([...revoked, ...states.clearAll()])) {
      states.clear(id)
    }
  }, { global: true })

  ctx.on('avenlo/silent-changed', (silent) => {
    if (silent) {
      pendingInitialAmbient = false
      if (ambientStartupTimer !== undefined) {
        clearTimeout(ambientStartupTimer)
        ambientStartupTimer = undefined
      }
    }
    ambient.onPanicSilent(silent)
  }, { global: true })

  cleanupRef.current = async () => {
    refreshToolsRef.current = undefined
    pendingInitialAmbient = false
    if (ambientStartupTimer !== undefined) {
      clearTimeout(ambientStartupTimer)
      ambientStartupTimer = undefined
    }
    ambient.dispose()
    controller.clearAllGeometry()
    gatedDefaultBackend.dispose?.()
    consent.dispose()
    await states.dispose()
  }

  interface InstalledAgentBinding {
    disposeTools: () => void
    readonly disposeScopeEffect: () => Promise<void> | void
  }

  await ctx.inject(['agents', 'tools'], async (scope) => {
    const installed = new Map<Agent, InstalledAgentBinding>()
    refreshToolsRef.current = () => {
      if (lifetime.signal.aborted) return
      for (const [agent, binding] of installed.entries()) {
        if (scope.agents.get(agent.id) !== agent || !scope.agents.roots().includes(agent)) {
          continue
        }
        binding.disposeTools()
        binding.disposeTools = registerObservationTools(agent, controller, lifetime.signal)
      }
    }

    const teardownAgent = async (agent: Agent): Promise<void> => {
      const binding = installed.get(agent)
      installed.delete(agent)
      binding?.disposeTools()
      controller.clearSessionGeometry(agent.session.id)
      consent.revokeSession(agent.session.id)
      await states.detach(agent.session.id)
      trackedSessions.delete(agent.session.id)
    }

    const install = async (agent: Agent): Promise<void> => {
      flushInitialAmbient()
      if (installed.has(agent)) return
      if (!scope.agents.roots().includes(agent)) return
      trackedSessions.add(agent.session.id)
      const disposeTools = registerObservationTools(agent, controller, lifetime.signal)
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
      installed.clear()
      controller.clearAllGeometry()
      for (const [agent, binding] of entries) {
        binding.disposeTools()
        consent.revokeSession(agent.session.id)
        trackedSessions.delete(agent.session.id)
      }
      await Promise.all(
        entries.map(async ([agent, binding]) => {
          await states.detach(agent.session.id)
          await binding.disposeScopeEffect()
        }),
      )
    })

    for (const agent of scope.agents.list()) {
      await install(agent)
    }
  })
}

/** Cordis plugin definition for `@deepseek-ai/dsh-avenlo-observation`. */
export default { name, inject, Config, apply }
