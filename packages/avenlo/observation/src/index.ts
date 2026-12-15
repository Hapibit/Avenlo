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
  assertSignalNotAborted,
  assertWindowScopedHotkeyAllowed,
  createCachedWatchThumbSampler,
  createCachedWatchThumbSamplerAsync,
  createLocalObservationBackend,
  createVerifiedWindowCache,
  decodeZoomResultPng,
  DEFAULT_PERSISTENT_IDLE_MS,
  DEFAULT_SCREENSHOT_TIMEOUT_MS,
  DEFAULT_STANDARD_SCREENSHOT_DIMENSION,
  DEFAULT_WINDOW_LIMIT,
  encodeBgra32ToPng,
  encodeBgra32ToPngAsync,
  filterTargetWindows,
  filterUiTreeByQuery,
  isPlainObject,
  mapImageCoordsToScreen,
  matchesUiQuery,
  MAX_BATCH_STEPS,
  MAX_SCREENSHOT_DIMENSION,
  MAX_SCREENSHOT_PNG_BYTES,
  MAX_UI_IDENTIFIER_CODEPOINTS,
  MAX_UI_QUERY_CODEPOINTS,
  MAX_UI_TREE_DEPTH,
  MAX_UI_TREE_ELEMENTS,
  MAX_UI_TREE_VISITED,
  MAX_WAIT_DURATION_MS,
  MIN_WAIT_DURATION_MS,
  normalizeHotkeyVirtualKeys,
  normalizeSinglePressKey,
  normalizeWindowsSendKey,
  parseFocusProbeJson,
  parsePowerShellFocusProbeJson,
  parsePowerShellScreenshotJson,
  parsePowerShellSenseJson,
  parsePowerShellUiTreeJson,
  parsePowerShellWatchThumbJson,
  parsePowerShellWindowsJson,
  parseScreenshotJson,
  parseSenseJson,
  parseWatchThumbJson,
  parseWindowsJson,
  sanitizeUiQuery,
  sanitizeUiText,
  scrubUiSecretValue,
  summarizeTargetWindows,
  toStableWindowHandle,
  UI_TREE_TIMEOUT_MS,
  waitWithAbortSignal,
} from './backend.ts'
import type {
  BatchActionDispatchResult,
  BatchStepDispatchOptions,
  CapturedWatchThumbData,
  CreateLocalObservationBackendOptions,
  ExtendedActionDispatchOptions,
  ExtendedObservationBackend,
  ParsedPowerShellScreenshot,
  ParsedScreenshotEnvelope,
  SomAnnotationElement,
  VerifiedWindowCache,
  ZoomInspectionRequest,
  ZoomInspectionResult,
} from './backend.ts'
import {
  CuaWorkerClient,
  resolveCuaWorkerLaunchSpec,
} from './backend-cua-worker.ts'
import { createLinuxObservationBackend } from './backend-linux.ts'
import { createMacOsObservationBackend } from './backend-macos.ts'
import { createBrowserLaneProvider } from './browser-lane.ts'
import type {
  CuaWorkerClientOptions,
  CuaWorkerHealth,
  CuaWorkerLaunchSpec,
  CuaWorkerOp,
  CuaWorkerRequest,
  CuaWorkerResponse,
  CuaWorkerVerifyStateResult,
  CuaWorkerZoomResult,
} from './backend-cua-worker.ts'
import {
  createCuaDriver,
  isCuaDriverModule,
  loadCuaDriverModule,
  resolveCuaDriverWorkspaceEntry,
} from './cua-driver-loader.ts'
import type { LoadCuaDriverOptions } from './cua-driver-loader.ts'
import {
  annotatePngWithHighlightBox,
  assertLiveRootAgent,
  classifyObservationRisk,
  normalizeObservationTarget,
  ObservationConsentManager,
} from './consent.ts'
import type {
  AuthorizeRiskContext,
  ClassifiedObservationRisk,
  ObservationRiskClassificationInput,
} from './consent.ts'
import { emitObservationConsentChanged } from './events.ts'
import type { ObservationConsentChangedPayload } from './events.ts'
import { createWin11McpL1Connector, createWinComL1Connector } from './l1-connectors.ts'
import { createDualLayerOcrService } from './ocr-pipeline.ts'
import { isPtcGuiAvailable, registerPtcGuiTool } from './ptc-gui-bridge.ts'
import { parseScreenScope } from './screen-target.ts'
import { ObservationUiRemote } from './remote.ts'
import type { ObservationUiRemoteOptions } from './remote.ts'
import {
  OBSERVATION_SETTINGS_FORMAT,
  ObservationSettingsStore,
  parseObservationSettingsJson,
  resolveObservationFeatureSettings,
  resolveObservationSettingsPath,
} from './settings-store.ts'
import type {
  ObservationSettingsDefaults,
  ObservationSettingsDocument,
  ObservationSettingsStoreOptions,
} from './settings-store.ts'
import { createDesktopSkillStore } from './skill-store.ts'
import { createVisionGrounderProvider } from './vision-grounder.ts'
import {
  fitObservationSnapshot,
  ObservationStateRegistry,
} from './state.ts'
import {
  DEFAULT_VERIFY_STATE_TIMEOUT_MS,
  DIRTY_RECT_HASH_TIMEOUT_MS,
  OBSERVATION_TOOL_KEYWORDS,
  ObservationController,
  ObservationExtensionHub,
  parseObservationAction,
  POST_ACTION_MAD_CHANGE_THRESHOLD,
  registerObservationTools,
} from './tools.ts'
import type {
  ObserveScreenResult,
  OptionalObservationToolDeferralService,
  RawActionInput,
  ZoomScreenResult,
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
  BatchFailedStep,
  BatchStepReceipt,
  BrowserLaneProvider,
  BrowserLaneRequest,
  BrowserLaneResult,
  CaptureGeometry,
  CoDriveEvent,
  CoDrivePhase,
  ConsentTier,
  CoordinateSpace,
  CuaActionResult,
  CuaDriverInstance,
  CuaDriverModule,
  CuaWindowElement,
  CuaWindowInfo,
  CuaWindowState,
  DesktopPulseService,
  DesktopPulseSnapshot,
  DesktopSkillRecipe,
  DesktopSkillRecipeStep,
  DesktopSkillReplayResult,
  DesktopSkillStoreLike,
  DualLayerOcrResult,
  FocusedElementProbe,
  HotkeyVirtualKey,
  InvokeElementPattern,
  L1ConnectorAction,
  L1ConnectorProvider,
  L1ConnectorResult,
  LocalObservationBackendOptions,
  MouseButton,
  ObservationAction,
  ObservationActionScalar,
  ObservationAtomicAction,
  ObservationBackend,
  ObservationControlReceipt,
  ObservationErrorCode,
  ObservationExtensionRegistry,
  ObservationFeatureSettingsPatch,
  ObservationLimits,
  ObservationRiskRule,
  ObservationRiskTier,
  ObservationSettingsView,
  ObservationSnapshot,
  ObservationUiStatus,
  ObservedWindow,
  OcrEngineKind,
  OcrProvider,
  OcrTextLine,
  PlatformBackendFactory,
  PostActionDiff,
  PostActionVerificationSource,
  R2ConfirmationPreview,
  RawForegroundSenseSample,
  RawWatchThumbnailSample,
  ScreenInspectionRequest,
  ScreenInspectionResult,
  StableWindowHandle,
  UiAutomationPatternName,
  UiElementNode,
  UiTreeSnapshot,
  VisionGrounderProvider,
  VisionGrounderRequest,
  VisionGrounderResult,
  WatchBufferedFrame,
} from './types.ts'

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
  annotatePngWithHighlightBox,
  assertLiveRootAgent,
  assertSignalNotAborted,
  assertWindowScopedHotkeyAllowed,
  classifyForegroundSample,
  classifyObservationRisk,
  computeAdaptiveWatchDelayMs,
  computeLumaMadScore,
  CONTROL_ALLOW_ONCE_LABEL,
  CONTROL_ALLOW_SESSION_LABEL,
  createBrowserLaneProvider,
  createCuaDriver,
  createCachedWatchThumbSampler,
  createCachedWatchThumbSamplerAsync,
  createDesktopSkillStore,
  createDualLayerOcrService,
  createLinuxObservationBackend,
  createLocalObservationBackend,
  createMacOsObservationBackend,
  createVerifiedWindowCache,
  createVisionGrounderProvider,
  createWin11McpL1Connector,
  createWinComL1Connector,
  CuaWorkerClient,
  decodeZoomResultPng,
  DEFAULT_AMBIENT_POLL_MS,
  DEFAULT_PERSISTENT_IDLE_MS,
  DEFAULT_SCREENSHOT_TIMEOUT_MS,
  DEFAULT_STANDARD_SCREENSHOT_DIMENSION,
  encodeBgra32ToPng,
  encodeBgra32ToPngAsync,
  DEFAULT_VERIFY_STATE_TIMEOUT_MS,
  DEFAULT_WINDOW_LIMIT,
  DENY_LABEL,
  DIRTY_RECT_HASH_TIMEOUT_MS,
  emitObservationConsentChanged,
  EPISTEMIC_NOTE,
  filterTargetWindows,
  filterUiTreeByQuery,
  fitObservationSnapshot,
  isCuaDriverModule,
  isPlainObject,
  isPtcGuiAvailable,
  loadCuaDriverModule,
  mapImageCoordsToScreen,
  matchesUiQuery,
  MAX_BATCH_STEPS,
  MAX_SCREENSHOT_DIMENSION,
  MAX_SCREENSHOT_PNG_BYTES,
  MAX_UI_IDENTIFIER_CODEPOINTS,
  MAX_UI_QUERY_CODEPOINTS,
  MAX_UI_TREE_DEPTH,
  MAX_UI_TREE_ELEMENTS,
  MAX_UI_TREE_VISITED,
  MAX_WAIT_DURATION_MS,
  MIN_WAIT_DURATION_MS,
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
  ObservationExtensionHub,
  ObservationSettingsStore,
  ObservationStateRegistry,
  ObservationUiRemote,
  parseFocusProbeJson,
  parseObservationAction,
  parseObservationSettingsJson,
  parsePowerShellFocusProbeJson,
  parsePowerShellScreenshotJson,
  parsePowerShellSenseJson,
  parsePowerShellUiTreeJson,
  parsePowerShellWatchThumbJson,
  parsePowerShellWindowsJson,
  parseScreenshotJson,
  parseSenseJson,
  parseWatchThumbJson,
  parseWindowsJson,
  POST_ACTION_MAD_CHANGE_THRESHOLD,
  READ_ONLY_ACTION_ERROR_MESSAGE,
  registerObservationTools,
  registerPtcGuiTool,
  resolveCuaDriverWorkspaceEntry,
  resolveCuaWorkerLaunchSpec,
  resolveObservationFeatureSettings,
  resolveObservationSettingsPath,
  sanitizeUiQuery,
  sanitizeUiText,
  scrubUiSecretValue,
  summarizeTargetWindows,
  toAbortedObservationError,
  toStableWindowHandle,
  UI_TREE_TIMEOUT_MS,
  UNTRUSTED_UI_WARNING,
  waitWithAbortSignal,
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
  AuthorizeRiskContext,
  BatchActionDispatchResult,
  BatchFailedStep,
  BatchStepDispatchOptions,
  BatchStepReceipt,
  BrowserLaneProvider,
  BrowserLaneRequest,
  BrowserLaneResult,
  CaptureGeometry,
  CapturedWatchThumbData,
  ClassifiedObservationRisk,
  CoDriveEvent,
  CoDrivePhase,
  ConsentTier,
  CoordinateSpace,
  CreateLocalObservationBackendOptions,
  CuaActionResult,
  CuaDriverInstance,
  CuaDriverModule,
  CuaWindowElement,
  CuaWindowInfo,
  CuaWindowState,
  CuaWorkerClientOptions,
  CuaWorkerHealth,
  CuaWorkerLaunchSpec,
  CuaWorkerOp,
  CuaWorkerRequest,
  CuaWorkerResponse,
  CuaWorkerVerifyStateResult,
  CuaWorkerZoomResult,
  DesktopPulseService,
  DesktopPulseSnapshot,
  DesktopSkillRecipe,
  DesktopSkillRecipeStep,
  DesktopSkillReplayResult,
  DesktopSkillStoreLike,
  DualLayerOcrResult,
  ExtendedActionDispatchOptions,
  ExtendedObservationBackend,
  FocusedElementProbe,
  HotkeyVirtualKey,
  InvokeElementPattern,
  L1ConnectorAction,
  L1ConnectorProvider,
  L1ConnectorResult,
  LoadCuaDriverOptions,
  LocalObservationBackendOptions,
  MouseButton,
  ObservationAction,
  ObservationActionScalar,
  ObservationAtomicAction,
  ObservationBackend,
  ObservationConsentChangedPayload,
  ObservationControlReceipt,
  ObservationErrorCode,
  ObservationExtensionRegistry,
  ObservationFeatureSettingsPatch,
  ObservationLimits,
  ObservationRiskClassificationInput,
  ObservationRiskRule,
  ObservationRiskTier,
  ObservationSettingsDefaults,
  ObservationSettingsDocument,
  ObservationSettingsStoreOptions,
  ObservationSettingsView,
  ObservationSnapshot,
  ObservationUiRemoteOptions,
  ObservationUiStatus,
  ObservedWindow,
  ObserveScreenResult,
  OcrEngineKind,
  OcrProvider,
  OcrTextLine,
  OptionalObservationToolDeferralService,
  ParsedPowerShellScreenshot,
  ParsedScreenshotEnvelope,
  PlatformBackendFactory,
  PostActionDiff,
  PostActionVerificationSource,
  R2ConfirmationPreview,
  RawActionInput,
  RawForegroundSenseSample,
  RawWatchThumbnailSample,
  ScreenInspectionRequest,
  ScreenInspectionResult,
  SomAnnotationElement,
  StableWindowHandle,
  UiAutomationPatternName,
  UiElementNode,
  UiTreeSnapshot,
  VerifiedWindowCache,
  VisionGrounderProvider,
  VisionGrounderRequest,
  VisionGrounderResult,
  WatchBufferedFrame,
  ZoomInspectionRequest,
  ZoomInspectionResult,
  ZoomScreenResult,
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

function hasBrowserTool(
  backend: ObservationBackend,
): backend is ObservationBackend & Pick<ExtendedObservationBackend, 'browserTool'> {
  return 'browserTool' in backend && typeof backend.browserTool === 'function'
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
  const initialSettings: ObservationSettingsDocument = existsSync(settingsStore.filePath())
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
      controllerRef.current?.clearSessionUiTree(sessionId)
      controllerRef.current?.clearSessionPasswordGuards(sessionId)
      controllerRef.current?.clearSessionR2SemanticGuards(sessionId)
      controllerRef.current?.clearSessionLastWindows(sessionId)
      ambientRef.current?.clearBufferedFrames()
      states.clear(sessionId)
    },
    onControlCleared: (sessionId) => {
      controllerRef.current?.clearSessionUiTree(sessionId)
    },
    onStateChanged: (sessionId) => {
      trackedSessions.add(sessionId)
    },
  })
  consentRef.current = consent

  const extensions = new ObservationExtensionHub()
  if (ctx.get('avenloObservationExtensions') === undefined) {
    ctx.provide('avenloObservationExtensions', extensions)
  }
  const disposeMacAdapter = extensions.registerPlatformAdapter('darwin', opts => createMacOsObservationBackend(opts))
  const disposeLinuxAdapter = extensions.registerPlatformAdapter('linux', opts => createLinuxObservationBackend(opts))

  let defaultBackend: ExtendedObservationBackend | undefined
  const ensureDefaultBackend = (): ExtendedObservationBackend => {
    if (defaultBackend === undefined) {
      const backendOptions: LocalObservationBackendOptions = {
        windowListLimit: config.windowListLimit ?? 30,
        commandTimeoutMs: config.commandTimeoutMs ?? 5000,
        screenshotTimeoutMs: config.screenshotTimeoutMs ?? DEFAULT_SCREENSHOT_TIMEOUT_MS,
        enableControl: () => controlEnabled,
      }
      const platformAdapter = extensions.getPlatformAdapter(process.platform)
      defaultBackend = platformAdapter !== undefined
        ? platformAdapter(backendOptions)
        : createLocalObservationBackend(backendOptions)
    }
    return defaultBackend
  }
  const gatedDefaultBackend: ExtendedObservationBackend = {
    get supportsZoom() {
      return ensureDefaultBackend().supportsZoom === true
    },
    listWindows: signal => ensureDefaultBackend().listWindows(signal),
    inspectScreen: (request, signal) => ensureDefaultBackend().inspectScreen(request, signal),
    senseForeground: signal => ensureDefaultBackend().senseForeground?.(signal) ?? Promise.resolve(null),
    sampleWatchThumbnail: (request, signal) =>
      ensureDefaultBackend().sampleWatchThumbnail?.(request, signal) ?? Promise.resolve(null),
    probeFocusedElement: (request, signal) =>
      ensureDefaultBackend().probeFocusedElement?.(request, signal) ?? Promise.resolve(null),
    verifyState: (input, signal) =>
      ensureDefaultBackend().verifyState?.(input, signal)
      ?? Promise.resolve({ ok: false, status: 2, stable: false, reason: 'unavailable' }),
    zoomRegion: (request, signal) => {
      const backend = ensureDefaultBackend()
      if (backend.zoomRegion === undefined) {
        return Promise.reject(new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: zoomRegion unavailable'))
      }
      return backend.zoomRegion(request, signal)
    },
    releaseModifiers: signal =>
      ensureDefaultBackend().releaseModifiers?.(signal)
      ?? Promise.resolve({ released: true, releasedAt: Date.now() }),
    browserTool: (toolName, args, signal) => {
      const backend = ensureDefaultBackend()
      if (backend.browserTool === undefined) {
        return Promise.reject(new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: browserTool unavailable'))
      }
      return backend.browserTool(toolName, args, signal)
    },
    workerHealth: (probeDriver, signal) =>
      ensureDefaultBackend().workerHealth?.(probeDriver, signal)
      ?? Promise.resolve({ ok: true, workerPid: process.pid, driverLoaded: false, available: false }),
    hibernate: () => {
      defaultBackend?.hibernate?.()
    },
    dispose: () => {
      defaultBackend?.dispose?.()
      defaultBackend = undefined
    },
    get performAction() {
      return controlEnabled ? ensureDefaultBackend().performAction : undefined
    },
    get performExtendedAction() {
      return controlEnabled ? ensureDefaultBackend().performExtendedAction : undefined
    },
    get performBatchAction() {
      return controlEnabled ? ensureDefaultBackend().performBatchAction : undefined
    },
    get bringToFront() {
      return controlEnabled ? ensureDefaultBackend().bringToFront : undefined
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
    extensions,
  )
  controllerRef.current = controller

  const currentSettingsDoc = () => (settingsStore.hasPersistedSettings() ? settingsStore.current() : initialSettings)
  const initialFeatures = resolveObservationFeatureSettings(initialSettings)
  const ocrService = createDualLayerOcrService()
  const disposeOcr = extensions.registerOcrProvider(ocrService)
  const browserLane = createBrowserLaneProvider({
    ctx,
    consent,
    resolveBackend: () => {
      const active = resolveBackend()
      return hasBrowserTool(active) ? active : undefined
    },
  })
  const disposeBrowserLane = extensions.registerBrowserLane(browserLane)
  const visionGrounder = createVisionGrounderProvider({
    groundingEndpoint: initialFeatures.groundingEndpoint,
    groundingModel: initialFeatures.groundingModel,
  })
  const disposeGrounder = extensions.registerVisionGrounder(visionGrounder)
  const winComConnector = createWinComL1Connector()
  const win11McpConnector = createWin11McpL1Connector()
  const disposeWinCom = extensions.registerL1Connector(winComConnector)
  const disposeWin11Mcp = extensions.registerL1Connector(win11McpConnector)
  const skillStoreBackendProxy: ExtendedObservationBackend = {
    listWindows: signal => resolveBackend().listWindows(signal),
    inspectScreen: (request, signal) => resolveBackend().inspectScreen(request, signal),
    get performAction() {
      return resolveBackend().performAction
    },
    get performExtendedAction() {
      const active: ObservationBackend & Partial<ExtendedObservationBackend> = resolveBackend()
      return active.performExtendedAction
    },
    verifyState: (input, signal) => {
      const active: ObservationBackend & Partial<ExtendedObservationBackend> = resolveBackend()
      return active.verifyState?.(input, signal)
        ?? Promise.resolve({ ok: true, status: 0, stable: true, elapsedMs: 0, samples: 0 })
    },
  }
  const skillStore = createDesktopSkillStore({
    defaultReplayRuntime: {
      backend: skillStoreBackendProxy,
      ocrProvider: ocrService,
      consent,
    },
  })
  const disposeSkillStore = extensions.registerSkillStore(skillStore)

  let panicSilentActive = false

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
    getFeatureSettings: () => {
      const doc = currentSettingsDoc()
      return {
        ...(doc.groundingEndpoint === undefined ? {} : { groundingEndpoint: doc.groundingEndpoint }),
        ...(doc.groundingModel === undefined ? {} : { groundingModel: doc.groundingModel }),
        ...(typeof doc.coDriveEnabled === 'boolean' ? { coDriveEnabled: doc.coDriveEnabled } : {}),
        ...(typeof doc.spotlightEnabled === 'boolean' ? { spotlightEnabled: doc.spotlightEnabled } : {}),
      }
    },
    persistFeatureSettings: async (patch) => {
      const updatedDoc = await settingsStore.update({
        ...(patch.groundingEndpoint === undefined ? {} : { groundingEndpoint: patch.groundingEndpoint }),
        ...(patch.groundingModel === undefined ? {} : { groundingModel: patch.groundingModel }),
        ...(typeof patch.coDriveEnabled === 'boolean' ? { coDriveEnabled: patch.coDriveEnabled } : {}),
        ...(typeof patch.spotlightEnabled === 'boolean' ? { spotlightEnabled: patch.spotlightEnabled } : {}),
      })
      const resolved = resolveObservationFeatureSettings(updatedDoc)
      visionGrounder.updateConfig({
        groundingEndpoint: resolved.groundingEndpoint,
        groundingModel: resolved.groundingModel,
      })
      if (!resolved.coDriveEnabled) {
        uiRemoteRef.current?.publishCoDriveState({
          active: false,
          sessionId: '',
          phase: 'paused',
          reason: 'disabled',
        })
      }
      return {
        ...(updatedDoc.groundingEndpoint === undefined ? {} : { groundingEndpoint: updatedDoc.groundingEndpoint }),
        ...(updatedDoc.groundingModel === undefined ? {} : { groundingModel: updatedDoc.groundingModel }),
        ...(typeof updatedDoc.coDriveEnabled === 'boolean' ? { coDriveEnabled: updatedDoc.coDriveEnabled } : {}),
        ...(typeof updatedDoc.spotlightEnabled === 'boolean' ? { spotlightEnabled: updatedDoc.spotlightEnabled } : {}),
      }
    },
    trackedSessions: () => trackedSessions,
    onGlobalRevoke: () => {
      controller.clearAllGeometry()
      controller.clearAllUiTree()
      controller.clearAllPasswordGuards()
      controller.clearAllR2SemanticGuards()
      controller.clearAllLastWindows()
    },
    onHibernate: () => {
      ocrService.hibernate()
      gatedDefaultBackend.hibernate?.()
    },
    onCoDriveInterrupt: async () => {
      const active: ObservationBackend & Partial<ExtendedObservationBackend> = resolveBackend()
      if (active.releaseModifiers !== undefined) {
        const res = await active.releaseModifiers(lifetime.signal)
        return res.released
      }
      return true
    },
  })
  controller.setCoDrivePublisher((event) => {
    const features = resolveObservationFeatureSettings(currentSettingsDoc())
    if (!features.coDriveEnabled && event.active) {
      return
    }
    if (!features.spotlightEnabled && event.targetRect !== undefined) {
      const { targetRect: _omitted, ...withoutRect } = event
      uiRemoteRef.current?.publishCoDriveState(withoutRect)
      return
    }
    uiRemoteRef.current?.publishCoDriveState(event)
  })

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end' && event.data.reason.kind === 'aborted') {
      consent.revokeControlSession(session.id)
    }
  })

  ctx.on('avenlo/panic-silent', (silent) => {
    panicSilentActive = silent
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
    controller.clearAllUiTree()
    controller.clearAllPasswordGuards()
    controller.clearAllR2SemanticGuards()
    controller.clearAllLastWindows()
    uiRemoteRef.current?.publishCoDriveState({ active: false, sessionId: '', phase: 'paused', reason: 'panic' })
    const active: ObservationBackend & Partial<ExtendedObservationBackend> = resolveBackend()
    if (active.releaseModifiers !== undefined) {
      void active.releaseModifiers(lifetime.signal).catch(() => undefined)
    }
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
    disposeSkillStore()
    disposeWin11Mcp()
    disposeWinCom()
    disposeGrounder()
    disposeBrowserLane()
    browserLane.dispose()
    disposeOcr()
    ocrService.dispose()
    disposeLinuxAdapter()
    disposeMacAdapter()
    ambient.dispose()
    controller.clearAllGeometry()
    controller.clearAllUiTree()
    controller.clearAllPasswordGuards()
    controller.clearAllR2SemanticGuards()
    controller.clearAllLastWindows()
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
    const registerAgentObservationBundle = (agent: Agent): () => void => {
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
    refreshToolsRef.current = () => {
      if (lifetime.signal.aborted) return
      for (const [agent, binding] of installed.entries()) {
        if (scope.agents.get(agent.id) !== agent || !scope.agents.roots().includes(agent)) {
          continue
        }
        binding.disposeTools()
        binding.disposeTools = registerAgentObservationBundle(agent)
      }
    }

    const teardownAgent = async (agent: Agent): Promise<void> => {
      const binding = installed.get(agent)
      installed.delete(agent)
      binding?.disposeTools()
      controller.clearSessionGeometry(agent.session.id)
      controller.clearSessionUiTree(agent.session.id)
      controller.clearSessionPasswordGuards(agent.session.id)
      controller.clearSessionR2SemanticGuards(agent.session.id)
      controller.clearSessionLastWindows(agent.session.id)
      consent.disposeSession(agent.session.id)
      browserLane.clearSession(agent.session.id)
      uiRemoteRef.current?.forgetSession(agent.session.id)
      await states.detach(agent.session.id)
      trackedSessions.delete(agent.session.id)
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
      installed.clear()
      controller.clearAllGeometry()
      controller.clearAllUiTree()
      controller.clearAllPasswordGuards()
      controller.clearAllR2SemanticGuards()
      controller.clearAllLastWindows()
      for (const [agent, binding] of entries) {
        binding.disposeTools()
        consent.disposeSession(agent.session.id)
        browserLane.clearSession(agent.session.id)
        uiRemoteRef.current?.forgetSession(agent.session.id)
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
