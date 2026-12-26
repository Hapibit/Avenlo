/** Public barrel re-exports for `@deepseek-ai/dsh-avenlo-observation`. */
export {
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
export type { AmbientSenseMonitorOptions } from './ambient-sense.ts'
export * from './skydive-control-kernel.ts'
export * from './skydive-capability.ts'
export * from './skydive-fast-input.ts'
export * from './skydive-input-verify.ts'
export * from './skydive-three-plane.ts'
export * from './skydive-trace.ts'

export {
  buildDeepUiProfileKey,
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
export type {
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

export { CuaWorkerClient, resolveCuaWorkerLaunchSpec } from './backend-cua-worker.ts'
export type {
  CuaWorkerClientOptions,
  CuaWorkerHealth,
  CuaWorkerLaunchSpec,
  CuaWorkerOp,
  CuaWorkerRequest,
  CuaWorkerResponse,
  CuaWorkerRoiCaptureResult,
  CuaWorkerVerifyStateResult,
  CuaWorkerZoomResult,
} from './backend-cua-worker.ts'

export { createLinuxObservationBackend } from './backend-linux.ts'
export { createMacOsObservationBackend } from './backend-macos.ts'
export { createBrowserLaneProvider } from './browser-lane.ts'
export {
  createCuaDriver,
  isCuaDriverModule,
  loadCuaDriverModule,
  resolveCuaDriverWorkspaceEntry,
} from './cua-driver-loader.ts'
export type { LoadCuaDriverOptions } from './cua-driver-loader.ts'
export {
  annotatePngWithHighlightBox,
  assertLiveRootAgent,
  classifyObservationRisk,
  hasObserveConsentForTarget,
  normalizeObservationTarget,
  ObservationConsentManager,
} from './consent.ts'
export type {
  AuthorizeRiskContext,
  ClassifiedObservationRisk,
  ObservationRiskClassificationInput,
} from './consent.ts'
export { emitObservationConsentChanged } from './events.ts'
export type { ObservationConsentChangedPayload } from './events.ts'
export {
  buildRedirectControlReceipt,
  InFlightControlRedirector,
  isUserRedirectInboxMessage,
  REDIRECT_DIAGNOSTIC_HINT,
} from './in-flight-redirect.ts'
export type {
  ControlRedirectReason,
  InFlightControlHandle,
  InFlightControlRedirectorOptions,
} from './in-flight-redirect.ts'
export { createWin11McpL1Connector, createWinComL1Connector } from './l1-connectors.ts'
export {
  computeLiveVisionIntervalMs,
  hasSessionVisionConsent,
  LIVE_VISION_ACTIVE_INTERVAL_MS,
  LIVE_VISION_KEYFRAME_MAX_AGE_MS,
  LIVE_VISION_MAD_CHANGE_THRESHOLD,
  LIVE_VISION_RING_CAPACITY,
  LIVE_VISION_RING_MAX_BYTES,
  LIVE_VISION_STATIC_INTERVAL_MS,
  LIVE_VISION_TICK_TIMEOUT_MS,
  LiveVisionStreamManager,
  resolveSessionVisionTarget,
} from './live-vision-stream.ts'
export type { LiveVisionStreamOptions } from './live-vision-stream.ts'
export { createDualLayerOcrService } from './ocr-pipeline.ts'
export { isPtcGuiAvailable, registerPtcGuiTool } from './ptc-gui-bridge.ts'
export { ObservationUiRemote } from './remote.ts'
export type { ObservationUiRemoteOptions } from './remote.ts'
export {
  OBSERVATION_SETTINGS_FORMAT,
  ObservationSettingsStore,
  parseObservationSettingsJson,
  resolveFastControlSettings,
  resolveObservationFeatureSettings,
  resolveObservationSettingsPath,
} from './settings-store.ts'
export type {
  ObservationSettings,
  ObservationSettingsDefaults,
  ObservationSettingsDocument,
  ObservationSettingsStoreOptions,
} from './settings-store.ts'
export { createDesktopSkillStore } from './skill-store.ts'
export { createVisionGrounderProvider } from './vision-grounder.ts'
export { fitObservationSnapshot, ObservationStateRegistry } from './state.ts'
export {
  DEFAULT_VERIFY_STATE_TIMEOUT_MS,
  DIRTY_RECT_HASH_TIMEOUT_MS,
  ObservationController,
  ObservationExtensionHub,
  parseObservationAction,
  POST_ACTION_MAD_CHANGE_THRESHOLD,
  registerObservationTools,
} from './tools.ts'
export type {
  ObserveScreenResult,
  RawActionInput,
  ZoomScreenResult,
} from './tools.ts'
export {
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

export type {
  AmbientActivityCategory,
  AmbientPauseReason,
  BatchFailedStep,
  BatchStepReceipt,
  BrowserLaneProvider,
  BrowserLaneRequest,
  BrowserLaneResult,
  CaptureGeometry,
  CoDriveEvent,
  CoDriveMode,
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
  FastControlSettingsPatch,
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
  ObservationSettingsSnapshot,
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

export { isMouseSpeedProfile, MOUSE_SPEED_PROFILES } from './types-fast-control.ts'
export type {
  FastControlSettingsFields,
  FastMouseBatchResult,
  FastMouseButton,
  FastMousePoint,
  FastMouseScrollDirection,
  FastMouseStep,
  KillSwitchReason,
  KillSwitchSnapshot,
  MouseSpeedProfile,
  MouseTrajectoryWaypoint,
  ResolvedFastControlSettings,
  RoiBounds,
  RoiDiffResult,
  RoiGrayscaleSample,
  VirtualScreenBounds,
} from './types-fast-control.ts'

export {
  CornerSlamDetector,
  DEFAULT_CORNER_MARGIN_PX,
  DEFAULT_DOUBLE_ESC_WINDOW_MS,
  DEFAULT_HUMAN_TAKEOVER_THRESHOLD_PX,
  DoubleEscDetector,
  HumanTakeoverDetector,
  KillSwitchCoordinator,
} from './kill-switch.ts'
export type {
  CornerSlamDetectorOptions,
  DoubleEscDetectorOptions,
  HumanTakeoverDetectorOptions,
  KillSwitchCoordinatorOptions,
} from './kill-switch.ts'

export {
  buildMouseClickInputSpecs,
  decodeWin32MouseInput,
  encodeWin32MouseInputs,
  executeFastMouseBatch,
  executeFastMouseStep,
  loadWin32FastMouseFfi,
  MOUSEEVENTF_ABSOLUTE,
  MOUSEEVENTF_HWHEEL,
  MOUSEEVENTF_LEFTDOWN,
  MOUSEEVENTF_LEFTUP,
  MOUSEEVENTF_MIDDLEDOWN,
  MOUSEEVENTF_MIDDLEUP,
  MOUSEEVENTF_MOVE,
  MOUSEEVENTF_RIGHTDOWN,
  MOUSEEVENTF_RIGHTUP,
  MOUSEEVENTF_VIRTUALDESK,
  MOUSEEVENTF_WHEEL,
  normalizeVirtualDesktopCoord,
  planMouseTrajectory,
  VK_ESCAPE,
  WIN32_INPUT_MOUSE,
  WIN32_INPUT_SIZE_X64,
  WIN32_INPUT_SIZE_X86,
  WIN32_WHEEL_DELTA,
} from './win32-fast-mouse.ts'
export type {
  DecodedWin32MouseInput,
  FastMouseExecutionOptions,
  NormalizedVirtualCoord,
  Win32MouseEventSpec,
  Win32MouseFfi,
} from './win32-fast-mouse.ts'

export {
  bgraToGrayscaleLuma,
  captureRoiGrayscale,
  clampRoiBounds,
  compareRoiGrayscale,
  computeRoiPixelMad,
  DEFAULT_ROI_CHANGED_RATIO_THRESHOLD,
  DEFAULT_ROI_MAD_THRESHOLD,
  DEFAULT_ROI_PIXEL_DELTA_THRESHOLD,
  DEFAULT_ROI_RADIUS,
  loadWin32RoiCaptureFfi,
} from './win32-fast-roi-diff.ts'
export type { RoiPixelMadMetrics, Win32RoiCaptureFfi } from './win32-fast-roi-diff.ts'

export type { CuaWorkerBackendSpec } from './backend.ts'
export type { SessionPerceptionSnapshot } from './capture-store.ts'
export {
  BrowserAddressBarBuffer,
  canonicalizeKeyboardToken,
  containsDangerousBrowserUriInValue,
  evaluateAddressBarBufferAction,
  evaluateBrowserKeyboardGuard,
  hasKnownForegroundProcess,
  isAddressBarControlFocus,
  isAddressBarFocusHotkey,
  isAddressBarUndoRedoHotkey,
  isBrowserForegroundProcess,
  isChromiumBrowserProcess,
  isClipboardPasteHotkey,
  isDangerousBrowserUriInput,
  normalizeKeyList,
  UNTRUSTED_DESKTOP_DATA_CLOSE,
  UNTRUSTED_DESKTOP_DATA_OPEN,
  wrapUntrustedDesktopData,
} from './skydive-structural-guards.ts'
export type {
  BrowserForegroundFocusInfo,
  BrowserKeyboardGuardResult,
} from './skydive-structural-guards.ts'
export {
  isDefaultChromiumUserDataDir,
  validateChrome136UserDataDir,
} from './browser-lane.ts'
export {
  computeEncodedContentRect,
  projectViewportNormPoint,
  unpadViewportNormCoord,
} from './skydive-viewport.ts'
export {
  createWin32SecureDesktopProbe,
  isSecureDesktopUacError,
  loadWin32SecureDesktopProbe,
  SECURE_DESKTOP_UAC_TAG,
  WIN32_DESKTOP_READOBJECTS,
  WIN32_ERROR_ACCESS_DENIED,
  type Win32SecureDesktopFfi,
  type Win32SecureDesktopProbe,
} from './win32-worker-guard.ts'
export type {
  PointSecurityProbeRequest,
  PointSecurityProbeResult,
  WebRtcEncodedContentRect,
  WebRtcStreamViewport,
} from './types.ts'
