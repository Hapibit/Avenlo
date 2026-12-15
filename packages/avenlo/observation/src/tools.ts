/** Model-facing observation and split-consent tools registered exclusively on live root Agent scopes. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-computer-use'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { sanitizeUiQuery } from './backend.ts'
import { CDP_BROWSER_TOOL_NAMES } from './browser-lane.ts'
import { assertLiveRootAgent, classifyObservationRisk, normalizeObservationTarget } from './consent.ts'
import type { ObservationConsentManager } from './consent.ts'
import { routeL1OrFallback } from './l1-connectors.ts'
import { DesktopSkillStore, sanitizeAndParameterizeRecipe } from './skill-store.ts'
import type { ObservationStateRegistry } from './state.ts'
import {
  applyLocalOcrAndFusion,
  buildCompactUiTreePayload,
  dedupAndPersistScreenshot,
  isExtendedBackend,
  isModelImageCapable,
  ObservationCaptureStore,
  ocrLineToUiElement,
  processZoomMedia,
  resolveScreenshotCaptureConfig,
  resolveZoomSourceCoords,
  runWithAbortSignal,
  scopeScreenInspection,
} from './tools-capture.ts'
import { executeControlActionFlow } from './tools-control.ts'
import {
  buildObservationToolDefinitions,
  isReadOnlyL1Operation,
  OBSERVATION_TOOL_KEYWORDS,
  parseDesktopSkillSteps,
  parseObservationAction,
  peekObservationToolDeferral,
} from './tools-schemas.ts'
import type {
  CompactUiTreePayload,
  ObserveScreenResult,
  OptionalObservationToolDeferralService,
  RawActionInput,
  ScreenshotDetail,
  ZoomScreenResult,
} from './tools-schemas.ts'
import {
  DEFAULT_VERIFY_STATE_TIMEOUT_MS,
  DIRTY_RECT_HASH_TIMEOUT_MS,
  ObservationGuardStore,
  POST_ACTION_MAD_CHANGE_THRESHOLD,
} from './tools-verify.ts'
import {
  ObservationError,
  UNTRUSTED_UI_WARNING,
} from './types.ts'
import type {
  BrowserLaneProvider,
  BrowserLaneRequest,
  BrowserLaneResult,
  CaptureGeometry,
  CoDriveEvent,
  DesktopSkillRecipe,
  DesktopSkillReplayResult,
  DesktopSkillStoreLike,
  L1ConnectorAction,
  L1ConnectorProvider,
  L1ConnectorResult,
  ObservationBackend,
  ObservationControlReceipt,
  ObservationExtensionRegistry,
  ObservationSnapshot,
  OcrProvider,
  PlatformBackendFactory,
  ScreenInspectionRequest,
  UiElementNode,
  VisionGrounderProvider,
} from './types.ts'
import { assertSignalNotAborted } from './ui-tree-utils.ts'

export {
  DEFAULT_VERIFY_STATE_TIMEOUT_MS,
  DIRTY_RECT_HASH_TIMEOUT_MS,
  OBSERVATION_TOOL_KEYWORDS,
  parseObservationAction,
  POST_ACTION_MAD_CHANGE_THRESHOLD,
}
export type {
  CompactUiTreePayload,
  ObserveScreenResult,
  OptionalObservationToolDeferralService,
  RawActionInput,
  ScreenshotDetail,
  ZoomScreenResult,
}

/** Read-only view and extension registration hub implementing {@link ObservationExtensionRegistry}. */
export class ObservationExtensionHub implements ObservationExtensionRegistry {
  private ocrProvider: OcrProvider | undefined
  private browserLaneProvider: BrowserLaneProvider | undefined
  private visionGrounderProvider: VisionGrounderProvider | undefined
  private readonly l1Connectors: L1ConnectorProvider[] = []
  private readonly platformAdapters = new Map<NodeJS.Platform, PlatformBackendFactory>()
  private skillStore: DesktopSkillStoreLike | undefined

  /**
   * Register the active OCR provider and return an idempotent disposer.
   * @param provider - RAM-only dual-layer OCR provider.
   * @returns Idempotent disposer clearing the provider if still current.
   */
  registerOcrProvider(provider: OcrProvider): () => void {
    this.ocrProvider = provider
    return () => {
      if (this.ocrProvider === provider) this.ocrProvider = undefined
    }
  }

  /**
   * Register the active CDP browser lane provider and return an idempotent disposer.
   * @param provider - CDP browser automation provider.
   * @returns Idempotent disposer clearing the provider if still current.
   */
  registerBrowserLane(provider: BrowserLaneProvider): () => void {
    this.browserLaneProvider = provider
    return () => {
      if (this.browserLaneProvider === provider) this.browserLaneProvider = undefined
    }
  }

  /**
   * Register the active Vision Grounder sidecar provider and return an idempotent disposer.
   * @param provider - Visual grounding provider.
   * @returns Idempotent disposer clearing the provider if still current.
   */
  registerVisionGrounder(provider: VisionGrounderProvider): () => void {
    this.visionGrounderProvider = provider
    return () => {
      if (this.visionGrounderProvider === provider) this.visionGrounderProvider = undefined
    }
  }

  /**
   * Append an L1 structured connector (`wincom` / `win11_mcp`) and return an idempotent disposer.
   * @param connector - Structured connector implementation.
   * @returns Idempotent disposer removing `connector` from the active list.
   */
  registerL1Connector(connector: L1ConnectorProvider): () => void {
    if (!this.l1Connectors.includes(connector)) {
      this.l1Connectors.push(connector)
    }
    return () => {
      const idx = this.l1Connectors.indexOf(connector)
      if (idx >= 0) this.l1Connectors.splice(idx, 1)
    }
  }

  /**
   * Register a platform-specific observation backend factory and return an idempotent disposer.
   * @param platform - Target Node platform identifier.
   * @param factory - Backend factory for `platform`.
   * @returns Idempotent disposer removing `factory` if still active.
   */
  registerPlatformAdapter(platform: NodeJS.Platform, factory: PlatformBackendFactory): () => void {
    this.platformAdapters.set(platform, factory)
    return () => {
      if (this.platformAdapters.get(platform) === factory) {
        this.platformAdapters.delete(platform)
      }
    }
  }

  /**
   * Register the desktop skill recipe store and return an idempotent disposer.
   * @param store - Skill store instance.
   * @returns Idempotent disposer clearing `store` if still active.
   */
  registerSkillStore(store: DesktopSkillStoreLike): () => void {
    this.skillStore = store
    return () => {
      if (this.skillStore === store) this.skillStore = undefined
    }
  }

  /**
   * Return the mounted OCR provider, if any.
   * @returns Active {@link OcrProvider} or `undefined`.
   */
  getOcrProvider(): OcrProvider | undefined {
    return this.ocrProvider
  }

  /**
   * Return the mounted CDP browser lane provider, if any.
   * @returns Active {@link BrowserLaneProvider} or `undefined`.
   */
  getBrowserLane(): BrowserLaneProvider | undefined {
    return this.browserLaneProvider
  }

  /**
   * Return the mounted Vision Grounder provider, if any.
   * @returns Active {@link VisionGrounderProvider} or `undefined`.
   */
  getVisionGrounder(): VisionGrounderProvider | undefined {
    return this.visionGrounderProvider
  }

  /**
   * Return all mounted L1 structured connectors.
   * @returns Read-only array of {@link L1ConnectorProvider} instances.
   */
  getL1Connectors(): readonly L1ConnectorProvider[] {
    return this.l1Connectors
  }

  /**
   * Look up a registered platform backend factory by Node platform identifier.
   * @param platform - Target Node platform.
   * @returns Registered {@link PlatformBackendFactory} or `undefined`.
   */
  getPlatformAdapter(platform: NodeJS.Platform): PlatformBackendFactory | undefined {
    return this.platformAdapters.get(platform)
  }

  /**
   * Return the mounted desktop skill store, if any.
   * @returns Active {@link DesktopSkillStoreLike} or `undefined`.
   */
  getSkillStore(): DesktopSkillStoreLike | undefined {
    return this.skillStore
  }
}

/** Coordinates consent checks, backend calls, `CaptureGeometry` caching, PNG attachment persistence, and `pluginState` updates. */
export class ObservationController {
  private readonly captureStore = new ObservationCaptureStore()
  private readonly guardStore = new ObservationGuardStore()
  private coDrivePublisher: ((event: CoDriveEvent) => void) | undefined

  /**
   * Construct an observation controller.
   * @param ctx - Host plugin context.
   * @param consent - Two-tier consent manager.
   * @param states - Session-scoped `pluginState` registry.
   * @param resolveBackend - Resolver returning the active {@link ObservationBackend}.
   * @param extensions - Optional extension registry hub for OCR, CDP browser, grounder, L1, and skills.
   */
  constructor(
    private readonly ctx: Context,
    private readonly consent: ObservationConsentManager,
    private readonly states: ObservationStateRegistry,
    private readonly resolveBackend: () => ObservationBackend,
    private readonly extensions?: ObservationExtensionHub,
  ) {}

  /**
   * Register a CoDrive event publisher (wired to `ObservationUiRemote.publishCoDriveState`).
   * @param publisher - CoDrive event sink or `undefined` to clear.
   */
  setCoDrivePublisher(publisher: ((event: CoDriveEvent) => void) | undefined): void {
    this.coDrivePublisher = publisher
  }

  /**
   * Return registered extension hub if mounted.
   * @returns Mounted {@link ObservationExtensionHub} or `undefined`.
   */
  getExtensions(): ObservationExtensionHub | undefined {
    return this.extensions
  }

  /**
   * Return whether the active backend exposes `zoomRegion` (used to register `avenlo_observe_zoom`).
   * @returns `true` when zoom inspection is supported by the active backend.
   */
  supportsZoom(): boolean {
    const backend = this.resolveBackend()
    return isExtendedBackend(backend) && backend.supportsZoom === true && backend.zoomRegion !== undefined
  }

  /**
   * Read the cached screenshot {@link CaptureGeometry} for a session and target, if available.
   * @param sessionId - Root session identity.
   * @param rawTarget - Optional target window/screen selector (defaults to `'screen'`).
   * @returns Cached capture geometry or `undefined`.
   */
  getSessionGeometry(sessionId: SessionId, rawTarget?: string): CaptureGeometry | undefined {
    const key = normalizeObservationTarget(rawTarget).key
    return this.captureStore.getGeometry(sessionId, key)
  }

  /**
   * Clear cached {@link CaptureGeometry} entries for one root session (or a single target within that session).
   * @param sessionId - Root session identity.
   * @param rawTarget - Optional specific target selector; when omitted, clears every target in the session.
   */
  clearSessionGeometry(sessionId: SessionId, rawTarget?: string): void {
    const targetKey = rawTarget === undefined ? undefined : normalizeObservationTarget(rawTarget).key
    this.captureStore.clearSessionGeometry(sessionId, targetKey)
  }

  /**
   * Clear cached {@link CaptureGeometry} entries across all root sessions (for example on global panic silence).
   */
  clearAllGeometry(): void {
    this.captureStore.clearAllGeometry()
  }

  /**
   * Read one cached {@link UiElementNode} by ID for `sessionId`, if still valid.
   * @param sessionId - Root session identity.
   * @param elementId - Compact UIA identifier (e.g. `'e3'`).
   * @returns Cached element descriptor or `undefined`.
   */
  getSessionUiElement(sessionId: SessionId, elementId: string): UiElementNode | undefined {
    return this.captureStore.getUiElement(sessionId, elementId)
  }

  /**
   * Clear the cached `uiTree` element index for one root session.
   * @param sessionId - Root session identity.
   */
  clearSessionUiTree(sessionId: SessionId): void {
    this.captureStore.deleteUiTree(sessionId)
  }

  /**
   * Clear cached `uiTree` element indices across all root sessions.
   */
  clearAllUiTree(): void {
    this.captureStore.clearAllUiTree()
  }

  /**
   * Clear persistent password-field guard boxes for one root session (called on observe-clear / session teardown, never on control-clear).
   * @param sessionId - Root session identity.
   */
  clearSessionPasswordGuards(sessionId: SessionId): void {
    this.guardStore.clearSessionPasswordGuards(sessionId)
  }

  /**
   * Clear persistent password-field guard boxes across all root sessions.
   */
  clearAllPasswordGuards(): void {
    this.guardStore.clearAllPasswordGuards()
  }

  /**
   * Clear persistent R2 semantic guard boxes for one root session (called on observe-clear / session teardown, never on control-clear).
   * @param sessionId - Root session identity.
   */
  clearSessionR2SemanticGuards(sessionId: SessionId): void {
    this.guardStore.clearSessionR2SemanticGuards(sessionId)
  }

  /**
   * Clear persistent R2 semantic guard boxes across all root sessions.
   */
  clearAllR2SemanticGuards(): void {
    this.guardStore.clearAllR2SemanticGuards()
  }

  /**
   * Clear cached visible windows for one root session.
   * @param sessionId - Root session identity.
   */
  clearSessionLastWindows(sessionId: SessionId): void {
    this.captureStore.clearSessionLastWindows(sessionId)
  }

  /**
   * Clear cached visible windows across all root sessions.
   */
  clearAllLastWindows(): void {
    this.captureStore.clearAllLastWindows()
  }

  /**
   * Return whether the active backend provides an input-capable `performAction` implementation.
   * @returns `true` when `avenlo_observe_act` can be dispatched against the backend.
   */
  supportsControlActions(): boolean {
    return this.resolveBackend().performAction !== undefined
  }

  /**
   * Request Tier 1 `observe` consent, list visible windows, and update `avenlo-observation` `pluginState`.
   * @param agent - Live root Agent.
   * @param signal - Cancellation signal.
   * @returns Written bounded snapshot.
   */
  async observeWindows(agent: Agent, signal: AbortSignal): Promise<ObservationSnapshot> {
    assertLiveRootAgent(this.ctx, agent)
    const sessionId = agent.session.id
    const combinedSignal = AbortSignal.any([this.consent.getSessionSignal(sessionId), signal])
    assertSignalNotAborted(combinedSignal)
    const expectedGeneration = this.states.generation(sessionId)
    const target = await this.consent.authorize(agent, 'observe', 'screen', combinedSignal)
    assertSignalNotAborted(combinedSignal)
    if (this.states.generation(sessionId) !== expectedGeneration) {
      throw new ObservationError('OBSERVE_DENIED', 'observation: 会话观察授权已在确认期间撤销或清空，已拦截窗口读取')
    }
    assertLiveRootAgent(this.ctx, agent)
    const releaseLease = this.consent.beginActiveLease(sessionId, 'observe', target.label)
    try {
      const windows = await runWithAbortSignal(
        combinedSignal,
        () => this.resolveBackend().listWindows(combinedSignal),
      )
      assertSignalNotAborted(combinedSignal)
      assertLiveRootAgent(this.ctx, agent)
      this.captureStore.setLastWindows(sessionId, windows)
      this.captureStore.invalidateTreeFromWindows(sessionId, windows)
      const activeWindow = windows.find(win => win.isForeground === true) ?? windows[0]
      const activeProvider = this.ctx.get('computerUse')?.providerName
      const summaryPrefix = activeProvider === undefined ? '' : `[computerUse:${activeProvider}] `
      const elementsSummary = windows.length === 0
        ? `${summaryPrefix}当前未检测到可见窗口。`
        : `${summaryPrefix}共检测到 ${String(windows.length)} 个可见窗口。`
      const persisted = this.states.write(
        sessionId,
        {
          observedAt: new Date().toISOString(),
          target: target.label,
          windowCount: windows.length,
          ...(activeWindow === undefined ? {} : { activeWindow }),
        },
        expectedGeneration,
      )
      return {
        ...persisted,
        windows,
        elementsSummary,
      }
    } finally {
      releaseLease()
    }
  }

  /**
   * Request Tier 1 `observe` consent for the target, inspect UI/screen metadata (and optional UIA tree),
   * persist any PNG screenshot only when the active model route supports image input and deployment attachment
   * limits permit, update the `CaptureGeometry` cache, and project summary-only state into `pluginState`.
   * @param agent - Live root Agent.
   * @param rawTarget - Optional target window/application or `'screen'`.
   * @param includeScreenshot - Whether to request a screenshot when supported by the backend and model route.
   * @param signal - Cancellation signal.
   * @param includeUiTree - Whether to request a bounded Windows UI Automation control tree in tool output.
   * @param detail - Screenshot resolution tier (`'standard'` defaults to 1568px; `'high'` allows 4096px).
   * @param uiQuery - Optional UIA keyword or role filter (`<= 80` characters).
   * @param annotateSom - Whether to draw Set-of-Mark (`e1`, `e2`, ...) labels when capturing both screenshot and UIA tree.
   * @param options - Optional persistence overrides (e.g. RAM-only folding via `persistScreenshot: false`).
   * @returns Written bounded snapshot alongside optional image attachment, UIA tree, and capture geometry.
   */
  async observeScreenWithAttachment(
    agent: Agent,
    rawTarget: string | undefined,
    includeScreenshot: boolean | undefined,
    signal: AbortSignal,
    includeUiTree?: boolean,
    detail?: ScreenshotDetail,
    uiQuery?: string,
    annotateSom?: boolean,
    options?: { readonly persistScreenshot?: boolean },
  ): Promise<ObserveScreenResult> {
    assertLiveRootAgent(this.ctx, agent)
    const normalizedUiQuery = sanitizeUiQuery(uiQuery)
    const sessionId = agent.session.id
    const combinedSignal = AbortSignal.any([this.consent.getSessionSignal(sessionId), signal])
    assertSignalNotAborted(combinedSignal)
    const expectedGeneration = this.states.generation(sessionId)
    const target = await this.consent.authorize(agent, 'observe', rawTarget, combinedSignal)
    assertSignalNotAborted(combinedSignal)
    if (this.states.generation(sessionId) !== expectedGeneration) {
      throw new ObservationError('OBSERVE_DENIED', 'observation: 会话观察授权已在确认期间撤销或清空，已拦截界面读取')
    }
    assertLiveRootAgent(this.ctx, agent)
    const releaseLease = this.consent.beginActiveLease(sessionId, 'observe', target.label)
    try {
      const imageCapable = includeScreenshot === false
        ? false
        : await isModelImageCapable(this.ctx, agent, combinedSignal)
      assertSignalNotAborted(combinedSignal)
      const ocrProvider = this.extensions?.getOcrProvider()
      const grounderProvider = this.extensions?.getVisionGrounder()
      const { requestScreenshot, maxDimension, shouldRequestSom } = resolveScreenshotCaptureConfig(
        includeScreenshot,
        imageCapable,
        ocrProvider !== undefined,
        includeUiTree,
        detail,
        annotateSom,
      )
      const inspectionRequest: ScreenInspectionRequest = {
        target: target.label,
        ...(requestScreenshot === undefined ? {} : { includeScreenshot: requestScreenshot }),
        ...(includeUiTree === undefined ? {} : { includeUiTree }),
        ...(maxDimension === undefined ? {} : { maxDimension }),
        ...(normalizedUiQuery === undefined ? {} : { uiQuery: normalizedUiQuery }),
        ...(shouldRequestSom ? { annotateSom: true } : {}),
      }
      const inspection = await runWithAbortSignal(
        combinedSignal,
        () => this.resolveBackend().inspectScreen(inspectionRequest, combinedSignal),
      )
      assertSignalNotAborted(combinedSignal)
      assertLiveRootAgent(this.ctx, agent)
      this.captureStore.mergeLastWindows(sessionId, inspection.windows, inspection.activeWindow)

      const scoped = scopeScreenInspection({
        targetLabel: target.label,
        includeUiTree,
        normalizedUiQuery,
        inspection,
      })
      const priorCachedUiTree = this.captureStore.getUiTree(sessionId)
      const fused = await applyLocalOcrAndFusion({
        imageCapable,
        targetLabel: target.label,
        includeUiTree,
        inspection,
        scopedActiveWindow: scoped.scopedActiveWindow,
        scopedUiTree: scoped.scopedUiTree,
        ocrProvider,
        grounderProvider,
        signal: combinedSignal,
      })

      const scopedUiTree = fused.scopedUiTree
      const r2CandidateElements: UiElementNode[] = []
      if (!scoped.targetMismatch && scoped.sanitizedTree !== undefined) {
        r2CandidateElements.push(...scoped.sanitizedTree.elements)
      }
      if (scopedUiTree !== undefined) {
        r2CandidateElements.push(...scopedUiTree.elements)
      }
      if (fused.ocrLines !== undefined && fused.ocrLines.length > 0) {
        for (const line of fused.ocrLines) {
          r2CandidateElements.push(ocrLineToUiElement(line))
        }
      }
      const uiTreeMeta = !scoped.targetMismatch ? (scopedUiTree ?? scoped.sanitizedTree) : undefined
      this.guardStore.recordSessionR2SemanticGuards({
        sessionId,
        targetKey: target.key,
        targetLabel: target.label,
        elements: r2CandidateElements,
        ...(scoped.scopedActiveWindow === undefined ? {} : { fallbackWindow: scoped.scopedActiveWindow }),
        ...(uiTreeMeta === undefined ? {} : { uiTreeMeta }),
        ...(inspection.captureGeometry === undefined ? {} : { lastScreenshotGeometry: inspection.captureGeometry }),
        mergeExisting: normalizedUiQuery !== undefined || scopedUiTree === undefined,
      })

      if (scopedUiTree !== undefined) {
        const storedEntry = this.captureStore.setSessionUiTree(
          sessionId,
          target.key,
          target.label,
          scopedUiTree,
          scoped.scopedActiveWindow,
          {
            ...(normalizedUiQuery === undefined ? {} : { uiQuery: normalizedUiQuery }),
            ...(inspection.captureGeometry === undefined ? {} : { lastScreenshotGeometry: inspection.captureGeometry }),
            ...(fused.ocrFullText === undefined ? {} : { lastOcrText: fused.ocrFullText }),
          },
        )
        if (storedEntry !== undefined) {
          this.guardStore.recordSessionPasswordGuards(sessionId, storedEntry)
        }
      } else {
        this.captureStore.invalidateTreeOnScreenMismatch(sessionId, target.key, scoped.scopedActiveWindow)
      }

      const somAnnotatedActive = shouldRequestSom && inspection.somAnnotated === true
      const persistScreenshot = options?.persistScreenshot !== false
      const mediaOutcome = await dedupAndPersistScreenshot({
        ctx: this.ctx,
        states: this.states,
        captureStore: this.captureStore,
        sessionId,
        targetKey: target.key,
        expectedGeneration,
        includeScreenshot,
        imageCapable,
        persistScreenshot,
        somAnnotatedActive,
        inspection,
        signal: combinedSignal,
      })
      assertSignalNotAborted(combinedSignal)
      assertLiveRootAgent(this.ctx, agent)

      const persistedAttachmentId = mediaOutcome.screenshotRef?.attachmentId ?? mediaOutcome.reusedAttachmentId
      const persisted = this.states.write(
        sessionId,
        {
          observedAt: new Date().toISOString(),
          target: target.label,
          ...(scoped.scopedWindows === undefined ? {} : { windowCount: scoped.scopedWindows.length }),
          ...(scoped.scopedActiveWindow === undefined ? {} : { activeWindow: scoped.scopedActiveWindow }),
          ...(persistedAttachmentId === undefined ? {} : { screenshotAttachmentId: persistedAttachmentId }),
        },
        expectedGeneration,
      )
      const snapshot: ObservationSnapshot = {
        ...persisted,
        ...(scoped.scopedWindows === undefined ? {} : { windows: scoped.scopedWindows }),
        ...(scoped.scopedElementsSummary === undefined ? {} : { elementsSummary: scoped.scopedElementsSummary }),
        ...(mediaOutcome.screenshotOmittedReason === undefined ? {} : { screenshotOmittedReason: mediaOutcome.screenshotOmittedReason }),
        ...(fused.capabilityNotice === undefined ? {} : { capabilityNotice: fused.capabilityNotice }),
      }
      const somAnnotated = somAnnotatedActive
        && (mediaOutcome.screenshotRef !== undefined || mediaOutcome.screenshotUnchanged)
        && scopedUiTree !== undefined
        && scopedUiTree.elements.length > 0
      const modelUiTree = scopedUiTree === undefined
        ? undefined
        : buildCompactUiTreePayload(scopedUiTree, priorCachedUiTree, target.key, normalizedUiQuery)

      return {
        snapshot,
        ...(mediaOutcome.screenshotRef === undefined ? {} : { screenshotRef: mediaOutcome.screenshotRef }),
        ...(mediaOutcome.screenshotUnchanged && mediaOutcome.reusedAttachmentId !== undefined
          ? { screenshotUnchanged: true, screenshotAttachmentId: mediaOutcome.reusedAttachmentId }
          : {}),
        ...(modelUiTree === undefined ? {} : { uiTree: modelUiTree }),
        ...(mediaOutcome.activeGeometry === undefined ? {} : { captureGeometry: mediaOutcome.activeGeometry }),
        ...(somAnnotated ? { somAnnotated: true } : {}),
        ...(fused.ocrLines === undefined ? {} : { ocrLines: fused.ocrLines }),
        ...(fused.capabilityNotice === undefined ? {} : { capabilityNotice: fused.capabilityNotice }),
        untrustedUiWarning: UNTRUSTED_UI_WARNING,
      }
    } finally {
      releaseLease()
    }
  }

  /**
   * Request Tier 1 `observe` consent for the target, inspect UI/screen metadata, persist any PNG screenshot, and update `pluginState`.
   * @param agent - Live root Agent.
   * @param rawTarget - Optional target window/application or `'screen'`.
   * @param includeScreenshot - Whether to request a screenshot when supported by the backend.
   * @param signal - Cancellation signal.
   * @param includeUiTree - Optional UIA control-tree flag.
   * @param detail - Optional screenshot resolution tier (`'standard'` or `'high'`).
   * @returns Written bounded snapshot.
   */
  async observeScreen(
    agent: Agent,
    rawTarget: string | undefined,
    includeScreenshot: boolean | undefined,
    signal: AbortSignal,
    includeUiTree?: boolean,
    detail?: ScreenshotDetail,
  ): Promise<ObservationSnapshot> {
    const { snapshot } = await this.observeScreenWithAttachment(agent, rawTarget, includeScreenshot, signal, includeUiTree, detail)
    return snapshot
  }

  /**
   * Zoom into a rectangular region of a consented window screenshot at native resolution (`R0` / Tier 1 `observe`),
   * caching the zoom geometry so subsequent actions with `from_zoom: true` translate coordinates cleanly.
   * @param agent - Live root Agent.
   * @param input - Zoom rectangle bounds, optional target selector, and grounding/persistence options.
   * @param signal - Cancellation signal.
   * @returns Cropped zoom metadata, geometry, and optional screenshot/grounding output.
   */
  async zoomScreen(
    agent: Agent,
    input: {
      readonly target?: string
      readonly x1: number
      readonly y1: number
      readonly x2: number
      readonly y2: number
      readonly fromZoom?: boolean
      readonly description?: string
      readonly query?: string
      readonly persistScreenshot?: boolean
    },
    signal: AbortSignal,
  ): Promise<ZoomScreenResult> {
    assertLiveRootAgent(this.ctx, agent)
    const sessionId = agent.session.id
    const combinedSignal = AbortSignal.any([this.consent.getSessionSignal(sessionId), signal])
    assertSignalNotAborted(combinedSignal)
    const expectedGeneration = this.states.generation(sessionId)
    const target = await this.consent.authorize(agent, 'observe', input.target, combinedSignal)
    assertSignalNotAborted(combinedSignal)
    if (this.states.generation(sessionId) !== expectedGeneration) {
      throw new ObservationError('OBSERVE_DENIED', 'observation: 会话观察授权已在确认期间撤销或清空，已拦截局部放大')
    }
    const backend = this.resolveBackend()
    if (!isExtendedBackend(backend) || backend.zoomRegion === undefined) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 当前后端不支持 zoom 局部放大采集')
    }
    const zoomBackend = backend
    const releaseLease = this.consent.beginActiveLease(sessionId, 'observe', target.label)
    try {
      const cachedHandle = this.captureStore.getUiTree(sessionId)?.windowHandle
      const resolvedCoords = resolveZoomSourceCoords(this.captureStore, sessionId, target.key, input)
      const zoomRes = await runWithAbortSignal(
        combinedSignal,
        () => {
          if (zoomBackend.zoomRegion === undefined) {
            throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 当前后端不支持 zoom 局部放大采集')
          }
          return zoomBackend.zoomRegion(
            {
              target: target.label,
              ...(cachedHandle === undefined ? {} : { pid: cachedHandle.pid, windowId: cachedHandle.windowId }),
              ...(resolvedCoords.sourceGeometry === undefined ? {} : { sourceGeometry: resolvedCoords.sourceGeometry }),
              x1: resolvedCoords.x1,
              y1: resolvedCoords.y1,
              x2: resolvedCoords.x2,
              y2: resolvedCoords.y2,
            },
            combinedSignal,
          )
        },
      )
      assertSignalNotAborted(combinedSignal)
      if (zoomRes.captureGeometry !== undefined) {
        this.captureStore.setZoomGeometries(sessionId, target.key, zoomRes.zoomId, zoomRes.captureGeometry)
      }
      const media = await processZoomMedia({
        ctx: this.ctx,
        agent,
        states: this.states,
        captureStore: this.captureStore,
        sessionId,
        expectedGeneration,
        input,
        screenshotPng: zoomRes.screenshotPng,
        captureGeometry: zoomRes.captureGeometry,
        grounderProvider: this.extensions?.getVisionGrounder(),
        ocrProvider: this.extensions?.getOcrProvider(),
        signal: combinedSignal,
      })
      return {
        zoomId: zoomRes.zoomId,
        target: target.label,
        pid: zoomRes.pid,
        windowId: zoomRes.windowId,
        ...(media.screenshotRef === undefined ? {} : { screenshotRef: media.screenshotRef }),
        ...(zoomRes.captureGeometry === undefined ? {} : { captureGeometry: zoomRes.captureGeometry }),
        ...(media.ocrLines === undefined ? {} : { ocrLines: media.ocrLines }),
        ...(media.grounded === undefined ? {} : { grounded: media.grounded }),
        fromZoom: true,
        untrustedUiWarning: UNTRUSTED_UI_WARNING,
      }
    } finally {
      releaseLease()
    }
  }

  /**
   * Revoke all observation/control grants for the root session, wipe cached screenshot geometry and UIA element index,
   * and clear `pluginState`.
   * @param agent - Live root Agent.
   * @returns Confirmation payload naming the cleared session.
   */
  clearSession(agent: Agent): { readonly cleared: true; readonly sessionId: string } {
    assertLiveRootAgent(this.ctx, agent)
    this.clearSessionGeometry(agent.session.id)
    this.clearSessionUiTree(agent.session.id)
    this.clearSessionPasswordGuards(agent.session.id)
    this.clearSessionR2SemanticGuards(agent.session.id)
    this.clearSessionLastWindows(agent.session.id)
    this.consent.revokeSession(agent.session.id)
    this.states.clear(agent.session.id)
    return { cleared: true, sessionId: agent.session.id }
  }

  /**
   * Request explicit Tier 2 `control` consent (never satisfied by `observe` grants), verify that neither
   * session revocation nor turn cancellation occurred while awaiting user confirmation, resolve any `'image'`
   * coordinates against cached {@link CaptureGeometry} or `element_id` against cached `uiTree`, and dispatch
   * either one atomic desktop input action or a bounded `1–6` step `batch` sequence.
   * @param agent - Live root Agent.
   * @param raw - Raw tool arguments describing the requested input action.
   * @param signal - Cancellation signal.
   * @returns Backend execution receipt including `coordinateSpace`, mapped coordinates, and post-action diagnostics.
   */
  async performControlAction(
    agent: Agent,
    raw: RawActionInput,
    signal: AbortSignal,
  ): Promise<ObservationControlReceipt> {
    return executeControlActionFlow(
      {
        ctx: this.ctx,
        consent: this.consent,
        states: this.states,
        resolveBackend: () => this.resolveBackend(),
        captureStore: this.captureStore,
        guardStore: this.guardStore,
        publishCoDrive: (event) => {
          this.coDrivePublisher?.(event)
        },
      },
      agent,
      raw,
      signal,
    )
  }

  /**
   * Dispatch a CDP browser lane operation (`page`, `get_browser_state`, `browser_*`) via the mounted
   * {@link BrowserLaneProvider}, enforcing R2 confirmation for first profile attach, uploads, downloads, and dialog accepts.
   * @param agent - Live root Agent.
   * @param request - CDP tool name and arguments payload.
   * @param signal - Cancellation signal.
   * @returns Browser lane execution result.
   */
  async performBrowserAction(
    agent: Agent,
    request: BrowserLaneRequest,
    signal: AbortSignal,
  ): Promise<BrowserLaneResult> {
    assertLiveRootAgent(this.ctx, agent)
    const browserLane = this.extensions?.getBrowserLane()
    if (browserLane === undefined) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 当前未挂载 CDP browserLane 驱动')
    }
    if (!CDP_BROWSER_TOOL_NAMES.has(request.toolName)) {
      throw new ObservationError('INVALID_ACTION', `observation: 不支持的浏览器 CDP 工具 "${request.toolName}"`)
    }
    const sessionId = agent.session.id
    const isReadOnly = request.toolName === 'get_browser_state'
    const combinedSignal = isReadOnly
      ? AbortSignal.any([this.consent.getSessionSignal(sessionId), signal])
      : AbortSignal.any([this.consent.getSessionSignal(sessionId), this.consent.getControlSignal(sessionId), signal])
    assertSignalNotAborted(combinedSignal)
    return await browserLane.execute(
      {
        ...request,
        sessionId,
      },
      combinedSignal,
    )
  }

  /**
   * Sanitize, parameterize, prompt explicit user confirmation via `ctx.userQuestions`, and persist a
   * parameterized desktop skill recipe via the mounted {@link DesktopSkillStoreLike}.
   * @param agent - Live root Agent.
   * @param input - Skill metadata, raw automation steps, and optional parameterization mappings.
   * @param signal - Cancellation signal.
   * @returns Persisted sanitized {@link DesktopSkillRecipe}.
   */
  async saveDesktopSkill(
    agent: Agent,
    input: {
      readonly id: string
      readonly name: string
      readonly description: string
      readonly steps: readonly Record<string, unknown>[]
      readonly parameters?: readonly string[]
      readonly parameterValues?: Readonly<Record<string, string>>
    },
    signal: AbortSignal,
  ): Promise<DesktopSkillRecipe> {
    assertLiveRootAgent(this.ctx, agent)
    const store = this.extensions?.getSkillStore()
    if (store === undefined) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 当前未挂载桌面技能存储 (DesktopSkillStore)')
    }
    const sessionId = agent.session.id
    const combinedSignal = AbortSignal.any([
      this.consent.getSessionSignal(sessionId),
      this.consent.getControlSignal(sessionId),
      signal,
    ])
    assertSignalNotAborted(combinedSignal)

    const parsedSteps = parseDesktopSkillSteps(input.steps)
    const now = new Date().toISOString()
    const sanitized = sanitizeAndParameterizeRecipe(
      {
        id: input.id,
        name: input.name,
        description: input.description,
        parameters: input.parameters ?? [],
        steps: parsedSteps,
        createdAt: now,
        updatedAt: now,
      },
      input.parameterValues,
    )

    const questions = this.ctx.get('userQuestions')
    if (questions === undefined) {
      throw new ObservationError(
        'CONTROL_DENIED',
        'observation: 保存桌面技能配方需要可用的 userQuestions 用户确认通道',
      )
    }
    const paramList = sanitized.parameters.length > 0 ? sanitized.parameters.join(', ') : '无'
    const approveLabel = '确认保存技能配方 (Save skill recipe)'
    const denyLabel = '拒绝 (Deny)'
    const answerBatch = await questions.ask({
      agent,
      signal: combinedSignal,
      questions: [
        {
          id: 'avenlo-skill-save-confirm',
          header: '保存自动化技能配方',
          question: `是否将「${sanitized.name}」保存为可复用的桌面技能配方（共 ${String(sanitized.steps.length)} 步）？`,
          detail: `技能 ID：${sanitized.id}；已脱敏并提取参数：${paramList}。高风险 R2 步骤回放时仍会强制暂停并要求截图确认。`,
          options: [{ label: approveLabel }, { label: denyLabel }],
        },
      ],
    })
    assertSignalNotAborted(combinedSignal)
    if (answerBatch.answers[0]?.selected[0] !== approveLabel) {
      throw new ObservationError('CONTROL_DENIED', 'observation: 用户取消了保存桌面技能配方')
    }
    return await store.saveSkill(sanitized, true)
  }

  /**
   * List saved desktop skill recipes as compact summaries (no consent needed for local catalog metadata).
   * @param agent - Live root Agent.
   * @param signal - Cancellation signal.
   * @returns Count and summary list of stored desktop skills.
   */
  async listDesktopSkills(agent: Agent, signal: AbortSignal): Promise<{
    readonly count: number
    readonly skills: ReadonlyArray<{
      readonly id: string
      readonly name: string
      readonly description: string
      readonly parameters: readonly string[]
      readonly stepCount: number
      readonly updatedAt: string
    }>
  }> {
    assertLiveRootAgent(this.ctx, agent)
    assertSignalNotAborted(signal)
    const store = this.extensions?.getSkillStore()
    if (store === undefined) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 当前未挂载桌面技能存储')
    }
    const skills = await store.listSkills()
    return {
      count: skills.length,
      skills: skills.map(s => ({
        id: s.id,
        name: s.name,
        description: s.description,
        parameters: s.parameters,
        stepCount: s.steps.length,
        updatedAt: s.updatedAt,
      })),
    }
  }

  /**
   * Replay a stored desktop skill recipe with 0-LLM local resolution and mandatory R2 highlighted screenshot confirmation.
   * @param agent - Live root Agent.
   * @param input - Skill identifier and optional template parameters.
   * @param signal - Cancellation signal.
   * @returns Structured replay outcome.
   */
  async replayDesktopSkill(
    agent: Agent,
    input: {
      readonly skillId: string
      readonly params?: Readonly<Record<string, string>>
    },
    signal: AbortSignal,
  ): Promise<DesktopSkillReplayResult> {
    assertLiveRootAgent(this.ctx, agent)
    const store = this.extensions?.getSkillStore()
    if (store === undefined || store.replaySkill === undefined) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 当前未挂载支持回放的桌面技能存储')
    }
    const sessionId = agent.session.id
    const combinedSignal = AbortSignal.any([
      this.consent.getSessionSignal(sessionId),
      this.consent.getControlSignal(sessionId),
      signal,
    ])
    assertSignalNotAborted(combinedSignal)
    const params = input.params ?? {}
    if (store instanceof DesktopSkillStore) {
      const ocrProvider = this.extensions?.getOcrProvider()
      const cachedPasswordNodes = this.guardStore.getSessionPasswordNodes(this.captureStore, sessionId)
      return await store.replaySkill(input.skillId, params, combinedSignal, {
        backend: this.resolveBackend(),
        ...(ocrProvider === undefined ? {} : { ocrProvider }),
        consent: this.consent,
        agent,
        ...(cachedPasswordNodes.length > 0 ? { cachedPasswordNodes } : {}),
      })
    }
    return await store.replaySkill(input.skillId, params, combinedSignal)
  }

  /**
   * Execute a structured L1 connector action (`wincom` / `win11_mcp`) gated by split observe/control/R2 consent,
   * returning either `{ lane: 'l1', ... }` or `{ lane: 'gui_fallback', reason }` when L1 declines.
   * @param agent - Live root Agent.
   * @param action - Connector type, operation name, target app, and structured parameters.
   * @param signal - Cancellation signal.
   * @returns L1 result or structured GUI fallback indicator.
   */
  async executeL1Connector(
    agent: Agent,
    action: L1ConnectorAction,
    signal: AbortSignal,
  ): Promise<{
    readonly lane: 'l1' | 'gui_fallback'
    readonly connectorId?: string
    readonly result?: L1ConnectorResult
    readonly reason?: string
  }> {
    assertLiveRootAgent(this.ctx, agent)
    const connectors = this.extensions?.getL1Connectors() ?? []
    if (connectors.length === 0) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 当前未挂载任何 L1 结构化连接器')
    }

    const sessionId = agent.session.id
    const operation = action.operation.trim()
    const isReadOnly = isReadOnlyL1Operation(action.connector, operation)

    const combinedSignal = isReadOnly
      ? AbortSignal.any([this.consent.getSessionSignal(sessionId), signal])
      : AbortSignal.any([this.consent.getSessionSignal(sessionId), this.consent.getControlSignal(sessionId), signal])
    assertSignalNotAborted(combinedSignal)

    const sanitizedParams: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(action.params)) {
      if (k === 'r1Consented' || k === 'r2Confirmed') continue
      sanitizedParams[k] = v
    }

    const rawApp = typeof sanitizedParams.app === 'string' ? sanitizedParams.app.trim() : undefined
    const targetRaw = action.target?.trim() || rawApp
    const targetLabel = normalizeObservationTarget(targetRaw).label
    const isStaticR2 = operation === 'export_pdf' || operation === 'save_as_overwrite'
    const riskEval = classifyObservationRisk({
      tier: isReadOnly ? 'observe' : 'control',
      rawTarget: targetLabel,
      actionKind: operation,
      ...(rawApp === undefined ? {} : { processName: rawApp }),
      ...(isStaticR2 ? { skillStepRiskTier: 'R2' as const } : {}),
    })
    const isR2 = isStaticR2 || riskEval.rule.tier === 'R2'

    await this.consent.authorize(
      agent,
      isReadOnly ? 'observe' : 'control',
      targetLabel,
      combinedSignal,
      {
        riskInput: {
          ...(isReadOnly ? { driverOp: 'observe' as const } : { actionKind: operation }),
          ...(rawApp === undefined ? {} : { processName: rawApp }),
          ...(isR2 ? { skillStepRiskTier: 'R2' as const } : {}),
        },
        actionSummary: `L1 ${action.connector}: ${operation}`,
      },
    )
    assertSignalNotAborted(combinedSignal)

    const buildAction = (r2Flag: boolean): L1ConnectorAction => ({
      connector: action.connector,
      operation,
      ...(action.target === undefined ? {} : { target: action.target }),
      params: {
        ...sanitizedParams,
        ...(isReadOnly ? {} : { r1Consented: true }),
        ...(r2Flag ? { r2Confirmed: true } : {}),
      },
    })

    const runRoute = (r2Flag: boolean) =>
      routeL1OrFallback(
        connectors,
        buildAction(r2Flag),
        reason => Promise.resolve({ fallbackReason: reason }),
        combinedSignal,
      )

    let outcome: Awaited<ReturnType<typeof runRoute>>
    try {
      outcome = await runRoute(isR2)
    } catch (error: unknown) {
      if (
        !isR2
        && error instanceof ObservationError
        && error.code === 'CONTROL_DENIED'
        && error.message.includes('r2Confirmed')
      ) {
        await this.consent.authorize(agent, 'control', targetLabel, combinedSignal, {
          riskInput: { actionKind: operation, skillStepRiskTier: 'R2' },
          actionSummary: `L1 ${action.connector}: ${operation} (R2)`,
        })
        assertSignalNotAborted(combinedSignal)
        outcome = await runRoute(true)
      } else {
        throw error
      }
    }

    if (outcome.lane === 'l1') {
      return {
        lane: 'l1',
        connectorId: outcome.connectorId,
        result: outcome.result,
      }
    }
    return {
      lane: 'gui_fallback',
      reason: outcome.reason,
    }
  }
}

/**
 * Register observation tools on one root Agent's scoped tool registry (`avenlo_observe_act` is registered
 * only when the active backend defines `performAction`).
 * @param agent - Live root Agent scope receiving the tool definitions.
 * @param controller - Host observation controller enforcing two-tier consent and `pluginState` updates.
 * @param lifetime - Host plugin lifetime abort signal.
 * @returns Idempotent disposer removing all registered observation tools from `agent.ctx.tools`.
 */
export function registerObservationTools(
  agent: Agent,
  controller: ObservationController,
  lifetime: AbortSignal,
): () => void {
  const definitions = buildObservationToolDefinitions(agent, controller, lifetime)
  const deferral = peekObservationToolDeferral(agent.ctx)
  const disposers = definitions.map(definition => (
    deferral !== undefined
      ? deferral.registerAgentTool(agent, definition, {
        category: 'observation',
        keywords: OBSERVATION_TOOL_KEYWORDS[definition.name] ?? ['看屏', '截屏', '窗口', '操控', 'screen', 'window', 'uia', 'click'],
      })
      : agent.ctx.tools.register(definition)
  ))
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const dispose of disposers) dispose()
  }
}
