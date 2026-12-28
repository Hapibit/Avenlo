/** Model-facing observation and split-consent tools registered exclusively on live root Agent scopes. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-computer-use'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { sanitizeUiQuery } from './backend.ts'
import { CDP_BROWSER_TOOL_NAMES } from './browser-lane.ts'
import { resolveOcrSourceGeometry } from './capture-geometry-utils.ts'
import { assertLiveRootAgent, classifyObservationRisk, normalizeObservationTarget } from './consent.ts'
import type { ObservationConsentManager } from './consent.ts'
import type { InFlightControlRedirector } from './in-flight-redirect.ts'
import { pickDefined } from './internal-utils.ts'
import { routeL1OrFallback } from './l1-connectors.ts'
import { DesktopSkillStore, sanitizeAndParameterizeRecipe } from './skill-store.ts'
import type { ObservationStateRegistry } from './state.ts'
import {
  applyLocalOcrAndFusion, attachBackgroundObserveOcr, buildCompactUiTreePayload, dedupAndPersistScreenshot,
  isExtendedBackend, isModelImageCapable, OBSERVE_IMAGE_CAPABLE_OCR_BUDGET_MS, ObservationCaptureStore,
  processZoomMedia, resolveScreenshotCaptureConfig, resolveZoomSourceCoords, runWithAbortSignal,
  scopeScreenInspection, type CachedUiTreeEntry,
} from './tools-capture.ts'
import { SKYDIVE_CAPTURE_MAX_DIMENSION } from './frame-budget.ts'
import { isSkydiveTurn, recordSkydiveVerifyOutcome, registerToolBatch, resetSkydiveTurnConsecutiveUnchanged } from './skydive-policy.ts'
import { resolveVisualAnnotation } from './skydive-annotations.ts'
import { recordInspectionSecurityGuards, resolveSecurityWindowIdentity } from './skydive-security.ts'
import { attachFusedScreenshotMeta, captureFusedPostActionScreenshot, resolveFusedScreenshotMode, type FusedScreenshotMode } from './skydive-fast-act.ts'
import type { ActionEnvelopeSource } from './skydive-fast-input.ts'
import type { SkydiveControlGear } from './skydive-control-kernel.ts'
import type { SkydiveThreePlaneRuntime } from './skydive-three-plane.ts'
import { executeControlActionFlow, inferRawTargetLabel, resolveSpeedGearSettleMs } from './tools-control.ts'
import { ObservationExtensionHub } from './tools-extensions.ts'
import {
  buildObservationToolDefinitions, isReadOnlyL1Operation, parseDesktopSkillSteps, parseObservationAction,
  type CompactUiTreePayload, type ObserveScreenResult, type RawActionInput, type ScreenshotDetail, type ZoomScreenResult,
} from './tools-schemas.ts'
import {
  DEFAULT_VERIFY_STATE_TIMEOUT_MS, DIRTY_RECT_HASH_TIMEOUT_MS, finalizeSkydiveControlReceipt,
  ObservationGuardStore, POST_ACTION_MAD_CHANGE_THRESHOLD, resolveVerifyStatus,
} from './tools-verify.ts'
import { ObservationError, UNTRUSTED_UI_WARNING } from './types.ts'
import type {
  BrowserLaneRequest,
  BrowserLaneResult,
  CaptureGeometry,
  CoDriveEvent,
  DesktopSkillRecipe,
  DesktopSkillReplayResult,
  L1ConnectorAction,
  L1ConnectorResult,
  ObservationBackend,
  ObservationControlReceipt,
  ObservationSnapshot,
  ResolvedFastControlSettings,
  ScreenInspectionRequest,
  UiElementNode,
} from './types.ts'
import { assertSignalNotAborted, reportObservationUnexpectedFallback } from './ui-tree-utils.ts'

export {
  DEFAULT_VERIFY_STATE_TIMEOUT_MS,
  DIRTY_RECT_HASH_TIMEOUT_MS,
  ObservationExtensionHub,
  parseObservationAction,
  POST_ACTION_MAD_CHANGE_THRESHOLD,
}
export type {
  CompactUiTreePayload,
  ObserveScreenResult,
  RawActionInput,
  ScreenshotDetail,
  ZoomScreenResult,
}

/** Optional task-gate hooks connecting `ObservationController` to the host Skydive control kernel. */
export interface ObservationTaskGate {
  readonly isHeld: (sessionId: SessionId) => boolean
  readonly waitCoDriveReady: (sessionId: SessionId, signal: AbortSignal) => Promise<void>
  readonly onExecBegin?: (sessionId: SessionId) => (() => void) | void
  readonly onExecEnd?: (sessionId: SessionId) => void
  readonly getSpeedGear?: (sessionId: SessionId) => SkydiveControlGear
  readonly onForegroundSample?: (sessionId: SessionId, action: string, fgBefore: unknown, fgAfter: unknown) => void
  readonly onVerifyTrace?: (event: {
    readonly sessionId: SessionId
    readonly callId?: string
    readonly action: string
    readonly verifyStatus: 'changed' | 'unchanged' | 'unknown'
    readonly captureMs?: number
  }) => void
  readonly onFocusLost?: (sessionId: SessionId, action: string, detail?: string) => void
  readonly supportsControlTools?: () => boolean
  readonly isControlEnabled?: () => boolean
}

/** Coordinates consent checks, backend calls, `CaptureGeometry` caching, PNG attachment persistence, and `pluginState` updates. */
export class ObservationController {
  private readonly captureStore = new ObservationCaptureStore()
  private readonly guardStore = new ObservationGuardStore()
  private coDrivePublisher: ((event: CoDriveEvent) => void) | undefined
  private redirector: InFlightControlRedirector | undefined
  private threePlane: SkydiveThreePlaneRuntime | undefined

  /**
   * Construct an observation controller.
   * @param ctx - Host plugin context.
   * @param consent - Two-tier consent manager.
   * @param states - Session-scoped `pluginState` registry.
   * @param resolveBackend - Resolver returning the active {@link ObservationBackend}.
   * @param extensions - Optional extension registry hub for OCR, CDP browser, grounder, L1, and skills.
   * @param resolveFastControl - Optional resolver returning persisted fast-control & kill-switch preferences.
   * @param redirector - Optional per-session soft mid-task redirector for in-flight desktop control actions.
   * @param taskGate - Revalidate task ownership and await physical takeover readiness during Skydive dispatch.
   */
  constructor(
    private readonly ctx: Context,
    private readonly consent: ObservationConsentManager,
    private readonly states: ObservationStateRegistry,
    private readonly resolveBackend: () => ObservationBackend,
    private readonly extensions?: ObservationExtensionHub,
    private readonly resolveFastControl?: () => ResolvedFastControlSettings,
    redirector?: InFlightControlRedirector,
    private readonly taskGate?: ObservationTaskGate,
  ) {
    this.redirector = redirector
  }

  /** Set the co-drive visual event publisher.
   * @param publisher - Event callback or `undefined` to detach. */
  setCoDrivePublisher(publisher: ((event: CoDriveEvent) => void) | undefined): void { this.coDrivePublisher = publisher }

  /** Set the per-session in-flight control redirector.
   * @param redirector - Redirector instance or `undefined` to detach. */
  setRedirector(redirector: InFlightControlRedirector | undefined): void { this.redirector = redirector }

  /** Attach or detach the Skydive three-plane runtime.
   * @param threePlane - Three-plane runtime bundle or `undefined`. */
  setThreePlane(threePlane: SkydiveThreePlaneRuntime | undefined): void { this.threePlane = threePlane }

  /** Return the mounted observation extension hub.
   * @returns Extension hub or `undefined`. */
  getExtensions(): ObservationExtensionHub | undefined { return this.extensions }

  /** Check whether the active backend supports region zoom capture.
   * @returns `true` when `zoomRegion` is enabled and implemented. */
  supportsZoom(): boolean {
    const backend = this.resolveBackend()
    return isExtendedBackend(backend) && backend.supportsZoom === true && backend.zoomRegion !== undefined
  }

  /** Return the session-scoped capture and geometry store.
   * @returns Internal {@link ObservationCaptureStore}. */
  getCaptureStore(): ObservationCaptureStore { return this.captureStore }

  /** Return the session-scoped security guard store.
   * @returns Internal {@link ObservationGuardStore}. */
  getGuardStore(): ObservationGuardStore { return this.guardStore }

  /** Read the cached screenshot {@link CaptureGeometry} for a session and target, if available.
   * @param sessionId - Root session identity.
   * @param rawTarget - Optional target window/screen selector (defaults to `'screen'`).
   * @returns Cached capture geometry or `undefined`. */
  getSessionGeometry(sessionId: SessionId, rawTarget?: string): CaptureGeometry | undefined {
    const key = normalizeObservationTarget(rawTarget).key
    return this.captureStore.getGeometry(sessionId, key)
  }

  /** Resolve and publish a co-drive visual annotation overlay event.
   * @param agent - Live root Agent.
   * @param args - Raw annotation parameters from the tool call.
   * @returns Tool response describing the published annotation. */
  publishVisualAnnotation(agent: Agent, args: Readonly<Record<string, unknown>>): Record<string, unknown> {
    const resolved = resolveVisualAnnotation(this.captureStore, agent.session.id, args)
    this.coDrivePublisher?.(resolved.event)
    return resolved.response
  }

  /** Clear cached {@link CaptureGeometry} entries for one root session (or a single target within that session).
   * @param sessionId - Root session identity.
   * @param rawTarget - Optional specific target selector; when omitted, clears every target in the session. */
  clearSessionGeometry(sessionId: SessionId, rawTarget?: string): void {
    const targetKey = rawTarget === undefined ? undefined : normalizeObservationTarget(rawTarget).key
    this.captureStore.clearSessionGeometry(sessionId, targetKey)
  }

  /** Clear cached {@link CaptureGeometry} entries across all root sessions (for example on global panic silence). */
  clearAllGeometry(): void {
    this.captureStore.clearAllGeometry()
  }

  /** Read one cached {@link UiElementNode} by ID for `sessionId`, if still valid.
   * @param sessionId - Root session identity.
   * @param elementId - Compact UIA identifier (e.g. `'e3'`).
   * @returns Cached element descriptor or `undefined`. */
  getSessionUiElement(sessionId: SessionId, elementId: string): UiElementNode | undefined {
    return this.captureStore.getUiElement(sessionId, elementId)
  }

  /** Clear the cached `uiTree` element index for one root session.
   * @param sessionId - Root session identity. */
  clearSessionUiTree(sessionId: SessionId): void {
    this.captureStore.deleteUiTree(sessionId)
  }

  /** Clear cached `uiTree` element indices across all root sessions. */
  clearAllUiTree(): void {
    this.captureStore.clearAllUiTree()
  }

  /** Clear cached security UI scan coverage for one root session.
   * @param sessionId - Root session identity. */
  clearSessionSecurityScans(sessionId: SessionId): void {
    this.guardStore.clearSessionSecurityScans(sessionId)
  }

  /** Clear cached security UI scan coverage across all root sessions. */
  clearAllSecurityScans(): void {
    this.guardStore.clearAllSecurityScans()
  }

  /** Clear cached visible windows for one root session.
   * @param sessionId - Root session identity. */
  clearSessionLastWindows(sessionId: SessionId): void {
    this.captureStore.clearSessionLastWindows(sessionId)
  }

  /** Clear cached visible windows across all root sessions. */
  clearAllLastWindows(): void {
    this.captureStore.clearAllLastWindows()
  }

  /** Return whether the active backend provides an input-capable `performAction` implementation.
   * @returns `true` when `avenlo_observe_act` can be dispatched against the backend. */
  supportsControlActions(): boolean {
    if (this.taskGate?.supportsControlTools !== undefined) return this.taskGate.supportsControlTools()
    return this.resolveBackend().performAction !== undefined
  }

  private sessionAbortSignal(sessionId: SessionId, signal: AbortSignal, includeControl = false): AbortSignal {
    const combined = includeControl
      ? AbortSignal.any([this.consent.getSessionSignal(sessionId), this.consent.getControlSignal(sessionId), signal])
      : AbortSignal.any([this.consent.getSessionSignal(sessionId), signal])
    assertSignalNotAborted(combined)
    return combined
  }

  private async authorizeObserveFlow(
    agent: Agent,
    rawTarget: string | undefined,
    signal: AbortSignal,
    revokedMessage: string,
  ) {
    assertLiveRootAgent(this.ctx, agent)
    const sessionId = agent.session.id
    const combinedSignal = this.sessionAbortSignal(sessionId, signal)
    const expectedGeneration = this.states.generation(sessionId)
    const target = await this.consent.authorize(agent, 'observe', rawTarget, combinedSignal)
    assertSignalNotAborted(combinedSignal)
    if (this.states.generation(sessionId) !== expectedGeneration) {
      throw new ObservationError('OBSERVE_DENIED', revokedMessage)
    }
    assertLiveRootAgent(this.ctx, agent)
    const releaseLease = this.consent.beginActiveLease(sessionId, 'observe', target.label)
    return { sessionId, combinedSignal, expectedGeneration, target, releaseLease }
  }

  /** Request Tier 1 `observe` consent, list visible windows, and update `avenlo-observation` `pluginState`.
   * @param agent - Live root Agent.
   * @param signal - Cancellation signal.
   * @returns Written bounded snapshot. */
  async observeWindows(agent: Agent, signal: AbortSignal): Promise<ObservationSnapshot> {
    const { sessionId, combinedSignal, expectedGeneration, target, releaseLease } = await this.authorizeObserveFlow(
      agent,
      'screen',
      signal,
      'observation: 会话观察授权已在确认期间撤销或清空，已拦截窗口读取',
    )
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
          ...pickDefined({ activeWindow }),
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
    options?: { readonly persistScreenshot?: boolean; readonly requireReference?: boolean },
  ): Promise<ObserveScreenResult> {
    const normalizedUiQuery = sanitizeUiQuery(uiQuery)
    const { sessionId, combinedSignal, expectedGeneration, target, releaseLease } = await this.authorizeObserveFlow(
      agent,
      rawTarget,
      signal,
      'observation: 会话观察授权已在确认期间撤销或清空，已拦截界面读取',
    )
    try {
      const imageCapable = includeScreenshot === false
        ? false
        : await isModelImageCapable(this.ctx, agent, combinedSignal)
      assertSignalNotAborted(combinedSignal)
      const skydiveTurn = isSkydiveTurn(agent)
      const skipSkydiveFullScreenOcr = skydiveTurn && imageCapable
      const ocrProvider = skipSkydiveFullScreenOcr ? undefined : this.extensions?.getOcrProvider()
      const grounderProvider = this.extensions?.getVisionGrounder()
      const { requestScreenshot, maxDimension: baseMaxDim, shouldRequestSom } = resolveScreenshotCaptureConfig(
        includeScreenshot,
        imageCapable,
        ocrProvider !== undefined,
        includeUiTree,
        detail,
        annotateSom,
      )
      const useBudgetFrame = skydiveTurn && requestScreenshot !== false
      const maxDimension = useBudgetFrame ? SKYDIVE_CAPTURE_MAX_DIMENSION : baseMaxDim
      const inspectionRequest: ScreenInspectionRequest = {
        target: target.label,
        ...pickDefined({
          includeScreenshot: requestScreenshot,
          includeUiTree,
          maxDimension,
          uiQuery: normalizedUiQuery,
          annotateSom: shouldRequestSom ? true : undefined,
        }),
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
      const previous = this.captureStore.matchScreenshot(sessionId, target.key, inspection.screenshotPng)
      const fused = await applyLocalOcrAndFusion({
        priorOcr: previous?.localOcr, imageCapable, targetLabel: target.label, includeUiTree, inspection,
        scopedActiveWindow: scoped.scopedActiveWindow, scopedUiTree: scoped.scopedUiTree, ocrProvider,
        grounderProvider, signal: combinedSignal, logger: this.ctx.logger,
        ...(imageCapable ? { ocrBudgetMs: OBSERVE_IMAGE_CAPABLE_OCR_BUDGET_MS } : {}),
      })

      const scopedUiTree = fused.scopedUiTree
      let storedEntry: CachedUiTreeEntry | undefined
      if (scopedUiTree !== undefined) {
        storedEntry = this.captureStore.setSessionUiTree(
          sessionId,
          target.key,
          target.label,
          scopedUiTree,
          scoped.scopedActiveWindow,
          pickDefined({
            uiQuery: normalizedUiQuery,
            lastScreenshotGeometry: inspection.captureGeometry,
            lastOcrText: fused.ocrFullText,
          }),
        )
      } else {
        this.captureStore.invalidateTreeOnScreenMismatch(sessionId, target.key, scoped.scopedActiveWindow)
      }
      const activeWindowId = resolveSecurityWindowIdentity({
        captureStore: this.captureStore,
        states: this.states,
        sessionId,
        targetKey: target.key,
        targetLabel: target.label,
        ...pickDefined({
          observedWindow: scoped.scopedActiveWindow,
          uiTreeMeta: scoped.sanitizedTree,
        }),
      })
      recordInspectionSecurityGuards({
        guardStore: this.guardStore,
        sessionId,
        targetKey: target.key,
        targetLabel: target.label,
        activeWindowId,
        ...pickDefined({
          sanitizedTree: scoped.sanitizedTree,
          scopedUiTree,
          storedEntry,
          ocrLines: fused.securityOcrLines ?? fused.ocrLines,
          activeWindow: scoped.scopedActiveWindow,
          captureGeometry: resolveOcrSourceGeometry(fused.localOcr, inspection.captureGeometry),
        }),
        targetMismatch: scoped.targetMismatch,
        hasUiQuery: normalizedUiQuery !== undefined,
      })

      const somAnnotatedActive = shouldRequestSom && inspection.somAnnotated === true
      const persistScreenshot = options?.persistScreenshot !== false
      const mediaOutcome = await dedupAndPersistScreenshot({
        previous,
        requireReference: options?.requireReference === true,
        localOcr: fused.localOcr,
        ctx: this.ctx,
        states: this.states,
        captureStore: this.captureStore,
        sessionId,
        targetKey: target.key,
        expectedGeneration,
        includeScreenshot,
        imageCapable,
        persistScreenshot,
        compressLargePng: detail !== 'high',
        useBudgetFrame,
        somAnnotatedActive,
        inspection,
        signal: combinedSignal,
      })
      assertSignalNotAborted(combinedSignal)
      assertLiveRootAgent(this.ctx, agent)
      attachBackgroundObserveOcr({
        pendingOcrPromise: fused.pendingOcrPromise, captureStore: this.captureStore, states: this.states,
        sessionId, targetKey: target.key, expectedGeneration, signal: combinedSignal, logger: this.ctx.logger,
        ...pickDefined({ baseGeometry: inspection.captureGeometry, displayedGeometry: mediaOutcome.activeGeometry }),
        onLateOcr: (late) => {
          recordInspectionSecurityGuards({
            guardStore: this.guardStore, sessionId, targetKey: target.key, targetLabel: target.label, activeWindowId,
            preserveSecurityCoverage: true, targetMismatch: scoped.targetMismatch, hasUiQuery: normalizedUiQuery !== undefined,
            ...pickDefined({
              sanitizedTree: scoped.sanitizedTree, scopedUiTree, storedEntry, ocrLines: late.lines,
              activeWindow: scoped.scopedActiveWindow, captureGeometry: mediaOutcome.activeGeometry,
            }),
          })
        },
      })
      if (skydiveTurn && !scoped.targetMismatch && (scopedUiTree !== undefined || (includeUiTree === false && imageCapable))) {
        this.threePlane?.capabilities.prepare(sessionId, { targetLabel: target.label })
      }

      const persistedAttachmentId = mediaOutcome.screenshotRef?.attachmentId ?? mediaOutcome.reusedAttachmentId
      const persisted = this.states.write(
        sessionId,
        {
          observedAt: new Date().toISOString(),
          target: target.label,
          ...pickDefined({
            windowCount: scoped.scopedWindows?.length,
            activeWindow: scoped.scopedActiveWindow,
            screenshotAttachmentId: persistedAttachmentId,
          }),
        },
        expectedGeneration,
      )
      const snapshot: ObservationSnapshot = {
        ...persisted,
        ...pickDefined({
          windows: scoped.scopedWindows,
          elementsSummary: scoped.scopedElementsSummary,
          screenshotOmittedReason: mediaOutcome.screenshotOmittedReason,
          capabilityNotice: fused.capabilityNotice,
        }),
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
        ...pickDefined({
          screenshotRef: mediaOutcome.screenshotRef,
          screenshotUnchanged: mediaOutcome.screenshotUnchanged && mediaOutcome.reusedAttachmentId !== undefined ? true : undefined,
          screenshotAttachmentId: mediaOutcome.screenshotUnchanged ? mediaOutcome.reusedAttachmentId : undefined,
          uiTree: modelUiTree,
          captureGeometry: mediaOutcome.activeGeometry,
          somAnnotated: somAnnotated ? true : undefined,
          ocrLines: fused.ocrLines,
          capabilityNotice: fused.capabilityNotice,
        }),
        untrustedUiWarning: UNTRUSTED_UI_WARNING,
      }
    } finally {
      releaseLease()
    }
  }

  /** Request Tier 1 `observe` consent for the target, inspect UI/screen metadata, persist any PNG screenshot, and update `pluginState`.
   * @param agent - Live root Agent.
   * @param rawTarget - Optional target window/application or `'screen'`.
   * @param includeScreenshot - Whether to request a screenshot when supported by the backend.
   * @param signal - Cancellation signal.
   * @param includeUiTree - Optional UIA control-tree flag.
   * @param detail - Optional screenshot resolution tier (`'standard'` or `'high'`).
   * @returns Written bounded snapshot. */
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

  /** Zoom into a rectangular region of a consented window screenshot at native resolution (`R0` / Tier 1 `observe`),
   * caching zoom geometry so subsequent `from_zoom: true` actions translate coordinates cleanly.
   * @param agent - Live root Agent.
   * @param input - Zoom rectangle bounds, optional target selector, and grounding/persistence options.
   * @param signal - Cancellation signal.
   * @returns Cropped zoom metadata, geometry, and optional screenshot/grounding output. */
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
    const { sessionId, combinedSignal, expectedGeneration, target, releaseLease } = await this.authorizeObserveFlow(
      agent,
      input.target,
      signal,
      'observation: 会话观察授权已在确认期间撤销或清空，已拦截局部放大',
    )
    try {
      const backend = this.resolveBackend()
      const zoom = isExtendedBackend(backend) ? backend.zoomRegion?.bind(backend) : undefined
      if (!zoom) {
        throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 当前后端不支持 zoom 局部放大采集')
      }
      const tree = this.captureStore.getUiTree(sessionId)
      const cachedHandle = tree?.targetKey === target.key ? tree.windowHandle : undefined
      const resolvedCoords = resolveZoomSourceCoords(this.captureStore, sessionId, target.key, input)
      this.captureStore.clearTargetZoom(sessionId, target.key)
      const zoomRes = await runWithAbortSignal(combinedSignal, () => zoom({
        target: target.label,
        ...resolvedCoords,
        ...pickDefined({ pid: cachedHandle?.pid, windowId: cachedHandle?.windowId }),
      }, combinedSignal))
      assertSignalNotAborted(combinedSignal)
      if (cachedHandle && (cachedHandle.pid !== zoomRes.pid || cachedHandle.windowId !== zoomRes.windowId)) {
        throw new ObservationError('INVALID_TARGET', 'observation: 放大图与已观察窗口不符，请重新观察目标。')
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
      assertSignalNotAborted(combinedSignal)
      const zoomGeometry = media.activeGeometry ?? zoomRes.captureGeometry
      if (zoomGeometry !== undefined) {
        this.captureStore.setZoomGeometries(sessionId, target.key, zoomRes.zoomId, zoomGeometry)
      }
      return {
        zoomId: zoomRes.zoomId,
        target: target.label,
        pid: zoomRes.pid,
        windowId: zoomRes.windowId,
        ...pickDefined({
          screenshotRef: media.screenshotRef,
          captureGeometry: zoomGeometry,
          ocrLines: media.ocrLines,
          grounded: media.grounded,
        }),
        fromZoom: true,
        untrustedUiWarning: UNTRUSTED_UI_WARNING,
      }
    } finally {
      releaseLease()
    }
  }

  /** Revoke all observation/control grants for the root session, wipe cached geometry/UIA index, and clear `pluginState`.
   * @param agent - Live root Agent.
   * @returns Confirmation payload naming the cleared session. */
  clearSession(agent: Agent): { readonly cleared: true; readonly sessionId: string } {
    assertLiveRootAgent(this.ctx, agent)
    this.clearSessionGeometry(agent.session.id)
    this.clearSessionUiTree(agent.session.id)
    this.clearSessionSecurityScans(agent.session.id)
    this.clearSessionLastWindows(agent.session.id)
    this.threePlane?.clearSession(agent.session.id)
    resetSkydiveTurnConsecutiveUnchanged(agent.ctx, agent.session.id)
    this.consent.revokeSession(agent.session.id)
    this.states.clear(agent.session.id)
    return { cleared: true, sessionId: agent.session.id }
  }

  /** Dispatch a consented desktop control action through the fast or standard pipeline.
   * @param agent - Live root Agent.
   * @param raw - Raw action payload from the model or caller.
   * @param signal - Cancellation signal.
   * @param onInputDelivered - Optional callback fired once physical input is delivered.
   * @param beforeInput - Optional hook invoked right before input dispatch.
   * @param fastOptions - Optional Skydive fast-path dispatch and verification overrides.
   * @returns Control execution receipt. */
  async performControlAction(
    agent: Agent,
    raw: RawActionInput,
    signal: AbortSignal,
    onInputDelivered?: () => void,
    beforeInput?: () => void,
    fastOptions?: {
      readonly actionSource?: ActionEnvelopeSource
      readonly callId?: string
      readonly fusedScreenshotMode?: Exclude<FusedScreenshotMode, 'none'>
      readonly awaitVerification?: boolean
      readonly onFastHandled?: (screenshotRef?: ImageAttachmentRef) => void
    },
  ): Promise<ObservationControlReceipt> {
    return executeControlActionFlow(
      {
        ctx: this.ctx, consent: this.consent, states: this.states,
        resolveBackend: () => this.resolveBackend(), captureStore: this.captureStore, guardStore: this.guardStore,
        ...pickDefined({ onInputDelivered, beforeInput, ...fastOptions }),
        ...this.taskGate,
        ...(this.threePlane === undefined ? {} : { fastInput: this.threePlane.fastInput, capabilities: this.threePlane.capabilities }),
        publishCoDrive: (event) => { this.coDrivePublisher?.(event) },
        ...(this.resolveFastControl === undefined ? {} : { resolveFastControl: this.resolveFastControl }),
        ...(this.redirector === undefined ? {} : { redirector: this.redirector }),
      },
      agent, raw, signal,
    )
  }

  /** Dispatch a control action and optionally capture a fused post-action screenshot.
   * @param agent - Live root Agent.
   * @param raw - Raw action payload from the model or caller.
   * @param signal - Cancellation signal.
   * @param callId - Optional tool-call identifier for Skydive input ack/trace correlation.
   * @param beforeInput - Optional hook invoked right before input dispatch.
   * @param actionSource - Optional origin tag for Skydive fast-path accounting.
   * @returns Control receipt paired with an optional post-action screenshot reference. */
  async performControlActionWithScreenshot(
    agent: Agent,
    raw: RawActionInput,
    signal: AbortSignal,
    callId?: string,
    beforeInput?: () => void,
    actionSource?: ActionEnvelopeSource,
  ): Promise<{ readonly receipt: ObservationControlReceipt; readonly screenshotRef?: ImageAttachmentRef }> {
    const sessionId = agent.session.id
    const skydive = isSkydiveTurn(agent)
    const mode = resolveFusedScreenshotMode(raw.return_screenshot ?? raw.returnScreenshot, {
      skydive, dryRun: raw.dryRun === true || raw.dry_run === true, actionKind: raw.action, redirected: false,
    })
    let reported = false
    const fastState: { handled: boolean; screenshotRef: ImageAttachmentRef | undefined } = { handled: false, screenshotRef: undefined }
    const onFastHandled = (ref?: ImageAttachmentRef) => { fastState.handled = true; fastState.screenshotRef = ref }
    const firstInput = skydive && callId ? () => {
      if (reported || fastState.handled) return
      reported = true
      try {
        agent.ctx.emit('avenlo/skydive-input-ack', { sessionId, callId, at: Date.now() })
      } catch (error) {
        reportObservationUnexpectedFallback('Skydive input timing', error, 'policy')
      }
    } : undefined
    if (mode === 'none') {
      const receipt = await this.performControlAction(agent, raw, signal, firstInput, beforeInput, {
        ...pickDefined({ actionSource, callId }), awaitVerification: false, onFastHandled,
      })
      return { receipt }
    }
    const targetLabel = inferRawTargetLabel(this.captureStore, sessionId, raw)
    const controlSignal = this.sessionAbortSignal(sessionId, signal, true)
    let deliveredAt: number | undefined
    let imageCapability: Promise<boolean> | undefined
    const receipt = await this.performControlAction(agent, raw, controlSignal, () => {
      deliveredAt = performance.now()
      firstInput?.()
      imageCapability ??= isModelImageCapable(this.ctx, agent, controlSignal).catch((error: unknown) => {
        if (!controlSignal.aborted) {
          this.ctx.logger.warn(
            'observation: model image capability probe failed; assuming text-only: %s',
            error instanceof Error ? error.message : String(error),
          )
        }
        return false
      })
    }, beforeInput, { ...pickDefined({ actionSource, callId }), fusedScreenshotMode: mode, onFastHandled })
    if (fastState.handled) {
      return { receipt, ...(fastState.screenshotRef === undefined ? {} : { screenshotRef: fastState.screenshotRef }) }
    }
    if (receipt.dryRun || receipt.redirected || receipt.escalated) return { receipt }
    const finalize = (base: ObservationControlReceipt, hasFusedScreenshot: boolean, label = targetLabel) => (
      skydive ? finalizeSkydiveControlReceipt({
        receipt: base, actionKind: raw.action, targetLabel: label, hasFusedScreenshot,
        recordVerifyOutcome: status => recordSkydiveVerifyOutcome(agent.ctx, sessionId, status),
      }) : base
    )
    const startedAt = deliveredAt ?? performance.now()
    let releaseLease: (() => void) | undefined
    let verifyTraceCaptureMs: number | undefined
    try {
      const imageCapable = await (imageCapability ?? isModelImageCapable(this.ctx, agent, controlSignal))
      assertSignalNotAborted(controlSignal)
      if (!imageCapable) {
        return { receipt: finalize(attachFusedScreenshotMeta(receipt, {
          fusedScreenshotMode: mode, fusedCaptureMs: Math.round(performance.now() - startedAt), omittedReason: 'model_not_image_capable',
        }), false) }
      }
      const observe = await this.authorizeObserveFlow(agent, targetLabel, controlSignal, 'observation: 观察授权已撤销，未采集操作后截图。')
      releaseLease = observe.releaseLease
      const fusedOcrProvider = this.extensions?.getOcrProvider()
      const rawSettle: unknown = Reflect.get(raw, 'settleMs') ?? Reflect.get(raw, 'settle_ms')
      const explicitSettleMs = typeof rawSettle === 'number' && Number.isFinite(rawSettle) ? rawSettle : undefined
      const effectiveFusedSettleMs = explicitSettleMs
        ?? (skydive ? resolveSpeedGearSettleMs(this.taskGate?.getSpeedGear?.(sessionId)) : undefined)
      const fused = await captureFusedPostActionScreenshot({
        ctx: this.ctx, startedAt, sessionId, backend: this.resolveBackend(), captureStore: this.captureStore,
        guardStore: this.guardStore, states: this.states, skydive, targetLabel: observe.target.label,
        actionKind: raw.action, mode, signal: observe.combinedSignal,
        ...(effectiveFusedSettleMs === undefined ? {} : { settleMs: effectiveFusedSettleMs }),
        ...(fusedOcrProvider === undefined ? {} : { ocrProvider: fusedOcrProvider }),
        ...(skydive ? { onSecurityScanned: (sid, label) => { this.threePlane?.capabilities.prepare(sid, { targetLabel: label }) } } : {}),
      })
      verifyTraceCaptureMs = fused.fusedCaptureMs
      assertSignalNotAborted(observe.combinedSignal)
      return {
        receipt: finalize(attachFusedScreenshotMeta(receipt, fused), fused.screenshotRef !== undefined, observe.target.label),
        ...(fused.screenshotRef === undefined ? {} : { screenshotRef: fused.screenshotRef }),
      }
    } catch (error: unknown) {
      if (controlSignal.aborted) return { receipt: finalize({ ...receipt, fusedScreenshotOmittedReason: 'aborted' }, false) }
      const detail = error instanceof Error ? error.message : String(error)
      this.ctx.logger.warn('observation: fused post-action screenshot failed: %s', detail)
      return { receipt: finalize({ ...receipt, fusedScreenshotOmittedReason: detail }, false) }
    } finally {
      releaseLease?.()
      if (skydive && raw.action !== 'wait') {
        this.taskGate?.onVerifyTrace?.({
          sessionId,
          ...(callId === undefined ? {} : { callId }),
          action: raw.action,
          verifyStatus: resolveVerifyStatus(receipt.postActionDiff),
          ...(verifyTraceCaptureMs === undefined ? {} : { captureMs: verifyTraceCaptureMs }),
        })
      }
    }
  }

  /** Dispatch a CDP browser lane operation (`page`, `get_browser_state`, `browser_*`) via {@link BrowserLaneProvider},
   * enforcing R2 confirmation for first profile attach, uploads, downloads, and dialog accepts.
   * @param agent - Live root Agent.
   * @param request - CDP tool name and arguments payload.
   * @param signal - Cancellation signal.
   * @returns Browser lane execution result. */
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
    const combinedSignal = this.sessionAbortSignal(sessionId, signal, request.toolName !== 'get_browser_state')
    return await browserLane.execute(
      {
        ...request,
        sessionId,
      },
      combinedSignal,
    )
  }

  /** Sanitize, parameterize, prompt confirmation via `ctx.userQuestions`, and persist a recipe via {@link DesktopSkillStoreLike}.
   * @param agent - Live root Agent.
   * @param input - Skill metadata, raw automation steps, and optional parameterization mappings.
   * @param signal - Cancellation signal.
   * @returns Persisted sanitized {@link DesktopSkillRecipe}. */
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
    const combinedSignal = this.sessionAbortSignal(agent.session.id, signal, true)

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

  /** List saved desktop skill recipes as compact summaries (no consent needed for local catalog metadata).
   * @param agent - Live root Agent.
   * @param signal - Cancellation signal.
   * @returns Count and summary list of stored desktop skills. */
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

  /** Replay a stored desktop skill recipe with 0-LLM local resolution and mandatory R2 highlighted screenshot confirmation.
   * @param agent - Live root Agent.
   * @param input - Skill identifier and optional template parameters.
   * @param signal - Cancellation signal.
   * @returns Structured replay outcome. */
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
    const combinedSignal = this.sessionAbortSignal(sessionId, signal, true)
    const params = input.params ?? {}
    if (store instanceof DesktopSkillStore) {
      const ocrProvider = this.extensions?.getOcrProvider()
      return await store.replaySkill(input.skillId, params, combinedSignal, {
        backend: this.resolveBackend(),
        ...(ocrProvider === undefined ? {} : { ocrProvider }),
        consent: this.consent,
        agent,
      })
    }
    return await store.replaySkill(input.skillId, params, combinedSignal)
  }

  /** Execute a structured L1 connector action (`wincom` / `win11_mcp`) gated by split observe/control/R2 consent,
   * returning either `{ lane: 'l1', ... }` or `{ lane: 'gui_fallback', reason }` when L1 declines.
   * @param agent - Live root Agent.
   * @param action - Connector type, operation name, target app, and structured parameters.
   * @param signal - Cancellation signal.
   * @returns L1 result or structured GUI fallback indicator. */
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
    const combinedSignal = this.sessionAbortSignal(sessionId, signal, !isReadOnly)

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

/** Register observation tools on one root Agent's scoped tool registry
 * (`avenlo_observe_act` is registered only when the active backend defines `performAction`).
 * @param agent - Live root Agent scope receiving the tool definitions.
 * @param controller - Host observation controller enforcing two-tier consent and `pluginState` updates.
 * @param lifetime - Host plugin lifetime abort signal.
 * @returns Idempotent disposer removing all registered observation tools from `agent.ctx.tools`. */
export function registerObservationTools(
  agent: Agent,
  controller: ObservationController,
  lifetime: AbortSignal,
): () => void {
  const definitions = buildObservationToolDefinitions(agent, controller, lifetime)
  return registerToolBatch(definitions, definition => agent.ctx.tools.register(definition))
}
