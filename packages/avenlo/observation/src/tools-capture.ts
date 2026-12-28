/**
 * Screen/window capture scoping, screenshot deduplication and attachment persistence,
 * local OCR fusion, UI tree diff compaction, and Zoom geometry caching helpers
 * for `@deepseek-ai/dsh-avenlo-observation`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { isAttachmentError } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { encodeBudgetFrame, encodePreviewJpegLocal, fitsDeepSeekBudget, resolveAttachmentOwner } from './frame-budget.ts'
import {
  DEFAULT_STANDARD_SCREENSHOT_DIMENSION,
  filterTargetWindows,
  filterUiTreeByQuery,
  mapImageCoordsToScreen,
  MAX_SCREENSHOT_DIMENSION,
  summarizeTargetWindows,
} from './backend.ts'
import type { ExtendedObservationBackend } from './backend.ts'
import { rescaleLocalOcrResult } from './capture-geometry-utils.ts'
import {
  buildCachedWindowIdentity,
  buildCompactUiTreePayload,
  ObservationCaptureStore,
  readEncodedImageDimensions,
  resolveDisplayedCaptureGeometry,
  resolveResizedAttachmentSize,
  SCREENSHOT_CACHE_TTL_MS,
  type CachedFallbackWindowMeta,
  type CachedScreenshotEntry,
  type CachedUiTreeEntry,
  type EncodedImageDimensions,
} from './capture-store.ts'
import {
  attachFrameOcr,
  commitAtomicFrame,
  commitZoomPreviewFrame,
  isSameFrameEntry,
} from './frame-snapshot.ts'
import { fuseOcrWithUiTree } from './ocr-fusion.ts'
import { isAbortOrTimeoutError, pickDefined, runWithAbortSignal, sanitizeSecurityError, setBoundedMapEntry } from './internal-utils.ts'
import { parseScreenScope } from './screen-target.ts'
import type { ObservationStateRegistry } from './state.ts'
import type { ScreenshotDetail } from './tools-schemas.ts'
import { ObservationError } from './types.ts'
import type {
  CaptureGeometry,
  ObservationBackend,
  ObservedWindow,
  OcrProvider,
  OcrTextLine,
  ScreenInspectionResult,
  UiTreeSnapshot,
  VisionGrounderProvider,
  VisionGrounderResult,
} from './types.ts'
import {
  assertSignalNotAborted,
  DEFAULT_UI_TREE_SCREENSHOT_DIMENSION,
  detectImageMediaType,
  reportObservationUnexpectedFallback,
  sanitizeUiTreeSnapshot,
} from './ui-tree-utils.ts'

export {
  buildCachedWindowIdentity,
  buildCompactUiTreePayload,
  ObservationCaptureStore,
  readEncodedImageDimensions,
  resolveDisplayedCaptureGeometry,
  resolveResizedAttachmentSize,
  runWithAbortSignal,
  SCREENSHOT_CACHE_TTL_MS,
  type CachedFallbackWindowMeta,
  type CachedScreenshotEntry,
  type CachedUiTreeEntry,
  type EncodedImageDimensions,
}

const MAX_COMPACT_ELEMENTS_SUMMARY_CHARS = 280
const MAX_COMPACT_WINDOWS = 8
const MAX_TEXT_ONLY_NO_TREE_OCR_LINES = 60

function sliceUtf16Safe(text: string, maxUnits: number): string {
  const limit = Math.trunc(maxUnits)
  if (limit <= 0 || text.length === 0) return ''
  if (text.length <= limit) return text
  const hi = text.charCodeAt(limit - 1)
  const lo = text.charCodeAt(limit)
  return text.slice(0, hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff ? limit - 1 : limit)
}

function compactObservedWindows(windows: readonly ObservedWindow[] | undefined): readonly ObservedWindow[] | undefined {
  if (windows === undefined || windows.length === 0) return windows
  const sorted = [...windows].sort((a, b) => Number(b.isForeground === true) - Number(a.isForeground === true))
  return sorted.slice(0, MAX_COMPACT_WINDOWS).map(win => ({
    id: win.id,
    processName: win.processName,
    title: win.title,
    ...pickDefined({
      windowId: win.windowId,
      isForeground: win.isForeground === true ? true : undefined,
    }),
  }))
}

/**
 * Type guard checking whether `backend` exposes extended worker/UIA methods.
 * @param backend - Active observation backend instance.
 * @returns `true` when any extended capability (`performExtendedAction`, `zoomRegion`, `verifyState`) exists.
 */
export function isExtendedBackend(backend: ObservationBackend): backend is ExtendedObservationBackend {
  return 'performExtendedAction' in backend || 'zoomRegion' in backend || 'verifyState' in backend
}

/**
 * Determine whether the active session's resolved LLM model accepts image input modalities.
 * @param ctx - Host Cordis context providing `llm` resolution.
 * @param agent - Owning live root Agent.
 * @param signal - Cancellation signal.
 * @returns `true` when the active model declares `'image'` in `inputModalities`.
 */
const MODEL_IMAGE_CAPABLE_TTL_MS = 60_000
const MAX_MODEL_CAPABLE_CACHE_ENTRIES = 64
const modelImageCapableCache = new WeakMap<object, Map<string, { readonly value: boolean; readonly expiresAt: number }>>()

export async function isModelImageCapable(ctx: Context, agent: Agent, signal: AbortSignal): Promise<boolean> {
  const routed = agent.session.requestHeader()?.config
  const provider = routed?.provider ?? agent.options.provider
  const model = routed?.model ?? agent.options.model
  const llm = ctx.get('llm')
  if (provider === undefined || provider.length === 0 || model === undefined || model.length === 0 || llm === undefined) {
    return false
  }
  const cacheKey = `${provider}\0${model}`
  const perLlm = modelImageCapableCache.get(llm)
  const cached = perLlm?.get(cacheKey)
  if (cached !== undefined && Date.now() < cached.expiresAt) {
    return cached.value
  }
  try {
    const info = await runWithAbortSignal(
      signal,
      () => llm.resolveModelInfo(provider, model, signal),
    )
    const capable = info.inputModalities?.includes('image') === true
    const targetMap = perLlm ?? new Map<string, { readonly value: boolean; readonly expiresAt: number }>()
    setBoundedMapEntry(
      targetMap,
      cacheKey,
      { value: capable, expiresAt: Date.now() + MODEL_IMAGE_CAPABLE_TTL_MS },
      MAX_MODEL_CAPABLE_CACHE_ENTRIES,
    )
    if (perLlm === undefined) modelImageCapableCache.set(llm, targetMap)
    return capable
  } catch {
    assertSignalNotAborted(signal)
    return false
  }
}

/**
 * Validate image limits and persist a captured raster buffer via `ctx.attachments` while checking session generation.
 * @param ctx - Host Cordis context providing `attachments`.
 * @param states - Session state registry guarding against mid-flight revocation.
 * @param pngBytes - Raw PNG/WebP/JPEG buffer bytes.
 * @param sessionId - Owning root session identifier.
 * @param expectedGeneration - Captured `states.generation(sessionId)` prior to I/O.
 * @param signal - Cancellation signal.
 * @returns Either `{ ref }` on success or `{ omittedReason }` when limits/availability prevent attachment storage.
 */
const STANDARD_SCREENSHOT_JPEG_MAX_BYTES = 260 * 1024

async function tryPersistScreenshot(
  ctx: Context,
  states: ObservationStateRegistry,
  pngBytes: Uint8Array,
  sessionId: SessionId,
  expectedGeneration: number,
  signal: AbortSignal,
  candidate?: CachedScreenshotEntry['fused'],
  compressLargePng = false,
  useBudgetFrame = false,
  sourceSize?: { readonly width: number; readonly height: number },
): Promise<{
  readonly ref?: ImageAttachmentRef
  readonly owner?: object
  readonly encodedBytes?: Uint8Array
  readonly omittedReason?: string
}> {
  assertSignalNotAborted(signal)
  if (states.generation(sessionId) !== expectedGeneration) {
    throw new ObservationError('OBSERVE_DENIED', 'observation: 会话观察授权已在读取期间撤销或清空，已丢弃过期快照')
  }
  const attachments = ctx.get('attachments')
  if (attachments === undefined) {
    return { omittedReason: 'attachments_unavailable' }
  }
  if (pngBytes.byteLength === 0) {
    return { omittedReason: 'empty_screenshot' }
  }
  const { maxImageBytes, maxMessageImageBytes, maxImagesPerMessage, mediaTypes } = attachments.imageLimits
  if (maxImagesPerMessage < 1) {
    return { omittedReason: 'screenshot_exceeds_max_images_per_message' }
  }
  const attachmentsOwner = resolveAttachmentOwner(attachments)
  const desiredMode = useBudgetFrame ? 'budget' : 'standard'
  // Reuse matching cached attachment before running Sharp encoding.
  if (candidate?.owner === attachmentsOwner && candidate.mode === desiredMode) {
    return { ref: candidate.ref, owner: attachmentsOwner }
  }
  let uploadBytes = pngBytes
  let detectedType = detectImageMediaType(pngBytes) ?? 'image/png'
  const rawEncoder = (attachments as {
    readonly encodePreviewJpeg?: (bytes: Uint8Array, maxBytes: number, maxSide?: number) => Promise<Uint8Array | undefined>
  }).encodePreviewJpeg
  const encoder = typeof rawEncoder === 'function' ? rawEncoder.bind(attachments) : encodePreviewJpegLocal
  if (useBudgetFrame) {
    const budgetStore = { imageLimits: attachments.imageLimits, encodePreviewJpeg: encoder }
    const encoded = await runWithAbortSignal(signal, () => encodeBudgetFrame(
      budgetStore,
      pngBytes,
      sourceSize?.width,
      sourceSize?.height,
      signal,
    ))
    assertSignalNotAborted(signal)
    if (encoded === undefined) return { omittedReason: 'encode_failed' }
    uploadBytes = encoded.data
    detectedType = encoded.mediaType
  } else if (
    compressLargePng
    && detectedType === 'image/png'
    && pngBytes.byteLength > STANDARD_SCREENSHOT_JPEG_MAX_BYTES
    && mediaTypes.includes('image/jpeg')
  ) {
    try {
      const maxSide = sourceSize !== undefined ? Math.min(1568, Math.max(sourceSize.width, sourceSize.height)) : 1568
      const jpeg = await runWithAbortSignal(signal, () => encoder(pngBytes, STANDARD_SCREENSHOT_JPEG_MAX_BYTES, maxSide))
      assertSignalNotAborted(signal)
      if (jpeg && jpeg.byteLength > 0 && jpeg.byteLength < pngBytes.byteLength && detectImageMediaType(jpeg) === 'image/jpeg') {
        uploadBytes = jpeg
        detectedType = 'image/jpeg'
      }
    } catch (error: unknown) {
      assertSignalNotAborted(signal)
      ctx.logger.debug('observation: standard screenshot JPEG compression skipped (%s)', error instanceof Error ? error.message : String(error))
    }
  }
  if (!mediaTypes.includes(detectedType)) {
    return { omittedReason: 'unsupported_image_media_type' }
  }
  if (uploadBytes.byteLength > maxImageBytes) {
    return { omittedReason: 'screenshot_exceeds_max_image_bytes' }
  }
  if (uploadBytes.byteLength > maxMessageImageBytes) {
    return { omittedReason: 'screenshot_exceeds_max_message_image_bytes' }
  }
  const ext = detectedType === 'image/webp' ? 'webp' : (detectedType === 'image/jpeg' ? 'jpg' : 'png')
  try {
    const ref = await runWithAbortSignal(
      signal,
      () => attachments.saveImage({
        data: uploadBytes,
        mediaType: detectedType,
        name: `avenlo-observation.${ext}`,
      }),
    )
    assertSignalNotAborted(signal)
    if (states.generation(sessionId) !== expectedGeneration) {
      throw new ObservationError('OBSERVE_DENIED', 'observation: 会话观察授权已在读取期间撤销或清空，已丢弃过期快照')
    }
    return {
      ref,
      owner: attachmentsOwner,
      ...(uploadBytes !== pngBytes ? { encodedBytes: uploadBytes } : {}),
    }
  } catch (error: unknown) {
    assertSignalNotAborted(signal)
    if (isAttachmentError(error)) {
      return { omittedReason: `attachment_error:${error.code}` }
    }
    throw error
  }
}

/**
 * Compute screenshot capture flags, resolution ceiling, and SoM annotation eligibility for `observeScreenWithAttachment`.
 * @param includeScreenshot - Caller-requested screenshot flag.
 * @param imageCapable - Whether the active model accepts image inputs.
 * @param hasOcrProvider - Whether a local OCR provider is mounted.
 * @param includeUiTree - Caller-requested UI tree flag.
 * @param detail - Optional screenshot detail tier (`'standard'` or `'high'`).
 * @param annotateSom - Caller-requested Set-of-Mark annotation flag.
 * @returns Effective backend request flags and max dimension.
 */
export function resolveScreenshotCaptureConfig(
  includeScreenshot: boolean | undefined,
  imageCapable: boolean,
  hasOcrProvider: boolean,
  includeUiTree: boolean | undefined,
  detail: ScreenshotDetail | undefined,
  annotateSom: boolean | undefined,
): {
  readonly requestScreenshot: boolean | undefined
  readonly maxDimension: number | undefined
  readonly shouldRequestSom: boolean
} {
  // Capture PNG in RAM for local OCR even when !imageCapable, without persisting attachments or sending images to text-only models.
  const requestScreenshot = includeScreenshot === false
    ? false
    : (imageCapable ? includeScreenshot : (hasOcrProvider ? true : false))
  const maxDimension = requestScreenshot === false
    ? undefined
    : (detail === 'high'
      ? MAX_SCREENSHOT_DIMENSION
      : (includeUiTree === true ? DEFAULT_UI_TREE_SCREENSHOT_DIMENSION : DEFAULT_STANDARD_SCREENSHOT_DIMENSION))
  const shouldRequestSom = annotateSom === true
    && imageCapable
    && requestScreenshot !== false
    && includeUiTree === true
  return { requestScreenshot, maxDimension, shouldRequestSom }
}

/** Result produced by {@link scopeScreenInspection}. */
export interface ScopedScreenInspection {
  readonly scopedWindows?: readonly ObservedWindow[]
  readonly scopedActiveWindow?: ObservedWindow
  readonly scopedElementsSummary?: string
  readonly scopedUiTree?: UiTreeSnapshot
  readonly sanitizedTree?: UiTreeSnapshot
  readonly targetMismatch: boolean
}

/**
 * Enforce target scope isolation on raw backend inspection windows, summary text, and UI Automation trees.
 * @param options - Consented target label, UI tree request options, and raw backend inspection payload.
 * @returns Scoped windows, summary, sanitized/filtered UI tree, and mismatch flag.
 */
export function scopeScreenInspection(options: {
  readonly targetLabel: string
  readonly includeUiTree: boolean | undefined
  readonly normalizedUiQuery: string | undefined
  readonly inspection: ScreenInspectionResult
}): ScopedScreenInspection {
  const { targetLabel, includeUiTree, normalizedUiQuery, inspection } = options
  const isScreenScope = parseScreenScope(targetLabel) !== undefined
  const reportedTarget = inspection.target.trim().toLowerCase()
  if (isScreenScope && (targetLabel !== 'screen' || reportedTarget.startsWith('screen:')) && reportedTarget !== targetLabel) {
    throw new ObservationError('BACKEND_FAILED', 'observation: 后端返回的屏幕范围与已授权范围不一致')
  }
  const scopedWindows = isScreenScope || inspection.windows === undefined
    ? inspection.windows
    : filterTargetWindows(inspection.windows, targetLabel)
  const scopedActiveWindow = isScreenScope
    ? inspection.activeWindow
    : (
      inspection.activeWindow !== undefined
      && filterTargetWindows([inspection.activeWindow], targetLabel).length > 0
    )
      ? inspection.activeWindow
      : scopedWindows?.[0]

  let scopedElementsSummary = inspection.elementsSummary
  if (!isScreenScope && inspection.windows !== undefined && scopedElementsSummary !== undefined) {
    const excludedWindows = inspection.windows.filter(
      win => filterTargetWindows([win], targetLabel).length === 0,
    )
    if (excludedWindows.some(win => win.title.length > 0 && scopedElementsSummary?.includes(win.title) === true)) {
      scopedElementsSummary = summarizeTargetWindows(scopedWindows ?? [], targetLabel)
    }
  }
  const boundedWindows = includeUiTree === false ? compactObservedWindows(scopedWindows) : scopedWindows
  if (includeUiTree === false && scopedElementsSummary !== undefined && scopedElementsSummary.length > MAX_COMPACT_ELEMENTS_SUMMARY_CHARS) {
    scopedElementsSummary = `${sliceUtf16Safe(scopedElementsSummary, MAX_COMPACT_ELEMENTS_SUMMARY_CHARS - 1)}…`
  }

  let scopedUiTree: UiTreeSnapshot | undefined
  let sanitizedTree: UiTreeSnapshot | undefined
  let targetMismatch = false
  if (inspection.uiTree !== undefined) {
    sanitizedTree = sanitizeUiTreeSnapshot(inspection.uiTree)
    const winRef = { id: sanitizedTree.pid, processName: sanitizedTree.processName, title: sanitizedTree.windowTitle || targetLabel }
    const mismatch = !isScreenScope
      && (sanitizedTree.windowTitle.length > 0 || sanitizedTree.processName.length > 0 || sanitizedTree.pid > 0)
      && filterTargetWindows([winRef], targetLabel).length === 0
    if (mismatch) {
      targetMismatch = true
      if (includeUiTree !== false) {
        scopedUiTree = {
          windowTitle: '', processName: '', pid: 0, coordinateSpace: 'screen',
          truncated: false, visitedCount: 0, elapsedMs: sanitizedTree.elapsedMs, elements: [], omittedReason: 'target_mismatch',
        }
      }
    } else if (includeUiTree !== false) {
      scopedUiTree = normalizedUiQuery === undefined ? sanitizedTree : filterUiTreeByQuery(sanitizedTree, normalizedUiQuery)
    }
  }

  return {
    ...pickDefined({
      scopedWindows: boundedWindows,
      scopedActiveWindow,
      scopedElementsSummary,
      scopedUiTree,
      sanitizedTree,
    }),
    targetMismatch,
  }
}

/** Maximum synchronous OCR wait in milliseconds when `imageCapable === true` so vision models never stall on local OCR. */
export const OBSERVE_IMAGE_CAPABLE_OCR_BUDGET_MS = 40

/**
 * Run RAM-only local OCR recognition and fuse recognized lines into the scoped UI tree when `!imageCapable`.
 * When `ocrBudgetMs` is provided for an image-capable model, waits at most `ocrBudgetMs` synchronously and returns
 * `pendingOcrPromise` so remaining OCR finishes in the background without blocking model response latency.
 * @param options - Scoped screen inspection state, optional OCR/grounder providers, and cancellation signal.
 * @returns Updated `scopedUiTree`, OCR lines, full OCR text, optional pending background OCR promise, and capability notice.
 */
export async function applyLocalOcrAndFusion(options: {
  readonly priorOcr?: CachedScreenshotEntry['localOcr']
  readonly imageCapable: boolean
  readonly targetLabel: string
  readonly includeUiTree: boolean | undefined
  readonly inspection: ScreenInspectionResult
  readonly scopedActiveWindow: ObservedWindow | undefined
  readonly scopedUiTree: UiTreeSnapshot | undefined
  readonly ocrProvider: OcrProvider | undefined
  readonly grounderProvider: VisionGrounderProvider | undefined
  readonly signal: AbortSignal
  readonly ocrBudgetMs?: number
  readonly logger?: { debug(message: string, ...args: unknown[]): void }
}): Promise<{
  readonly scopedUiTree?: UiTreeSnapshot
  readonly ocrLines?: readonly OcrTextLine[]
  readonly ocrFullText?: string
  readonly localOcr?: CachedScreenshotEntry['localOcr']
  readonly pendingOcrPromise?: Promise<CachedScreenshotEntry['localOcr'] | undefined>
  readonly securityOcrLines?: readonly OcrTextLine[]
  readonly securityOcrFullText?: string
  readonly capabilityNotice?: 'text_only_uia_ocr_boundary'
}> {
  const {
    imageCapable, targetLabel, includeUiTree, inspection, scopedActiveWindow, ocrProvider, grounderProvider, signal, logger,
  } = options
  let scopedUiTree = options.scopedUiTree
  let ocrLines: readonly OcrTextLine[] | undefined = inspection.ocrLines
  let ocrFullText: string | undefined
  let capabilityNotice: 'text_only_uia_ocr_boundary' | undefined = inspection.capabilityNotice

  // Cache successful local recognition only. Window metadata and security checks are rebuilt on every capture.
  let localOcr: CachedScreenshotEntry['localOcr']
  let pendingOcrPromise: Promise<CachedScreenshotEntry['localOcr'] | undefined> | undefined
  if (!ocrLines?.length && ocrProvider && inspection.screenshotPng?.byteLength) {
    assertSignalNotAborted(signal)
    if (options.priorOcr?.provider === ocrProvider) {
      localOcr = options.priorOcr
    } else {
      const pngBytes = inspection.screenshotPng
      const runRecognize = async (): Promise<CachedScreenshotEntry['localOcr'] | undefined> => {
        try {
          const result = await ocrProvider.recognizePng(pngBytes, signal)
          const rawW = inspection.captureGeometry?.outputWidth ?? inspection.screenshotWidth
          const rawH = inspection.captureGeometry?.outputHeight ?? inspection.screenshotHeight
          return result.ok
            ? {
              provider: ocrProvider,
              lines: result.lines,
              fullText: result.fullText,
              ...(rawW !== undefined && rawW > 0 ? { coordinateWidth: rawW } : {}),
              ...(rawH !== undefined && rawH > 0 ? { coordinateHeight: rawH } : {}),
            }
            : undefined
        } catch (error: unknown) {
          assertSignalNotAborted(signal)
          if (logger !== undefined) {
            logger.debug('observation: local OCR failed: %s', error instanceof Error ? error.message : String(error))
          } else {
            reportObservationUnexpectedFallback('observation local OCR recognition failed', error, 'policy')
          }
          return undefined
        }
      }
      const ocrBudgetMs = options.ocrBudgetMs
      if (imageCapable && ocrBudgetMs === 0) {
        pendingOcrPromise = runRecognize()
      } else if (imageCapable && ocrBudgetMs !== undefined && Number.isFinite(ocrBudgetMs) && ocrBudgetMs > 0) {
        const ocrTask = runRecognize()
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          const settled = await Promise.race([
            ocrTask.then(resolved => ({ kind: 'done' as const, localOcr: resolved })),
            new Promise<{ readonly kind: 'timeout' }>((resolve) => {
              timer = setTimeout(() => { resolve({ kind: 'timeout' }) }, Math.ceil(ocrBudgetMs))
              timer.unref()
            }),
          ])
          if (settled.kind === 'done') {
            localOcr = settled.localOcr
          } else {
            pendingOcrPromise = ocrTask
          }
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
      } else {
        localOcr = await runRecognize()
      }
    }
    assertSignalNotAborted(signal)
    if (localOcr) {
      ocrLines = localOcr.lines
      ocrFullText = localOcr.fullText
    }
  }

  let securityOcrLines = ocrLines
  let securityOcrFullText = ocrFullText ?? ocrLines?.map(line => line.text).join('\n')
  if (imageCapable) {
    ocrLines = undefined
    ocrFullText = undefined
  } else {
    const viewportWidth = inspection.screenshotWidth ?? inspection.captureGeometry?.outputWidth
    const viewportHeight = inspection.screenshotHeight ?? inspection.captureGeometry?.outputHeight
    const fusion = fuseOcrWithUiTree({
      uiElements: scopedUiTree?.elements ?? [],
      ocrLines: ocrLines ?? [],
      imageCapable: false,
      groundingEndpointConfigured: grounderProvider?.isConfigured() ?? false,
      ...(viewportWidth !== undefined && viewportHeight !== undefined
        ? { viewportBounds: { w: viewportWidth, h: viewportHeight } }
        : {}),
    })
    if (ocrLines !== undefined || fusion.ocrLines.length > 0) {
      securityOcrLines = fusion.ocrLines
      securityOcrFullText = fusion.ocrLines.map(line => line.text).join('\n')
      ocrLines = includeUiTree === false && fusion.ocrLines.length > MAX_TEXT_ONLY_NO_TREE_OCR_LINES
        ? fusion.ocrLines.slice(0, MAX_TEXT_ONLY_NO_TREE_OCR_LINES)
        : fusion.ocrLines
      ocrFullText = includeUiTree === false ? undefined : securityOcrFullText
    }
    if (fusion.syntheticNodes.length > 0) {
      if (scopedUiTree !== undefined) {
        scopedUiTree = { ...scopedUiTree, elements: fusion.fusedElements }
      } else if (includeUiTree === true) {
        scopedUiTree = {
          windowTitle: scopedActiveWindow?.title ?? targetLabel,
          processName: scopedActiveWindow?.processName ?? '',
          pid: scopedActiveWindow?.id ?? 0,
          ...(scopedActiveWindow?.windowId === undefined ? {} : { windowId: scopedActiveWindow.windowId }),
          coordinateSpace: 'screen',
          truncated: false,
          visitedCount: fusion.syntheticNodes.length,
          elapsedMs: 0,
          elements: fusion.syntheticNodes,
        }
      }
    }
    if (capabilityNotice === undefined && fusion.capabilityNotice !== undefined) {
      capabilityNotice = fusion.capabilityNotice
    }
  }

  return pickDefined({
    scopedUiTree, ocrLines, ocrFullText, localOcr, pendingOcrPromise, securityOcrLines, securityOcrFullText, capabilityNotice,
  })
}

/**
 * Attach a background completion handler for local OCR that exceeded {@link OBSERVE_IMAGE_CAPABLE_OCR_BUDGET_MS},
 * updating the cached screenshot OCR lines and security guards only if the exact same capture is still current.
 */
export function attachBackgroundObserveOcr(options: {
  readonly pendingOcrPromise: Promise<CachedScreenshotEntry['localOcr'] | undefined> | undefined
  readonly captureStore: ObservationCaptureStore
  readonly states?: ObservationStateRegistry
  readonly sessionId: SessionId
  readonly targetKey: string
  readonly expectedGeneration?: number
  readonly expectedFused?: CachedScreenshotEntry['fused']
  readonly signal: AbortSignal
  readonly baseGeometry?: CaptureGeometry
  readonly displayedGeometry?: CaptureGeometry
  readonly onLateOcr: (localOcr: NonNullable<CachedScreenshotEntry['localOcr']>) => void
  readonly logger?: { debug(message: string, ...args: unknown[]): void }
}): void {
  const {
    pendingOcrPromise, captureStore, states, sessionId,
    expectedGeneration, expectedFused, signal, baseGeometry, displayedGeometry, onLateOcr, logger,
  } = options
  if (pendingOcrPromise === undefined) return
  const pendingShot = captureStore.getLastScreenshot(sessionId)
  void pendingOcrPromise.then((lateOcr) => {
    if (
      lateOcr === undefined
      || signal.aborted
      || (states !== undefined && expectedGeneration !== undefined && states.generation(sessionId) !== expectedGeneration)
      || pendingShot === undefined
      || (expectedFused !== undefined && pendingShot.fused !== expectedFused)
      || !isSameFrameEntry(captureStore.getLastScreenshot(sessionId), pendingShot)
    ) {
      return
    }
    const targetGeom = displayedGeometry ?? pendingShot.geometry
    const alignedOcr = rescaleLocalOcrResult(lateOcr, baseGeometry, targetGeom) ?? lateOcr
    if (!attachFrameOcr(captureStore, sessionId, pendingShot, alignedOcr)) return
    if (alignedOcr.lines.length > 0) onLateOcr(alignedOcr)
  }).catch((error: unknown) => {
    if (!signal.aborted) {
      logger?.debug('observation: background observe OCR failed: %s', error instanceof Error ? error.message : String(error))
    }
  })
}

/**
 * Reuse byte-identical frames within a single authorized target, persist new screenshots to attachment storage,
 * and refresh `captureStore` screenshot and target geometry caches with one canonical {@link CaptureGeometry}.
 * @param options - Capture store, attachment context, inspection frame, and cache flags.
 * @returns Persisted attachment metadata, deduplication flags, and active `CaptureGeometry`.
 */
export async function dedupAndPersistScreenshot(options: {
  readonly previous: CachedScreenshotEntry | undefined
  readonly requireReference?: boolean
  readonly localOcr: CachedScreenshotEntry['localOcr']
  readonly ctx: Context
  readonly states: ObservationStateRegistry
  readonly captureStore: ObservationCaptureStore
  readonly sessionId: SessionId
  readonly targetKey: string
  readonly expectedGeneration: number
  readonly includeScreenshot: boolean | undefined
  readonly imageCapable: boolean
  readonly persistScreenshot: boolean
  readonly compressLargePng?: boolean
  readonly useBudgetFrame?: boolean
  readonly somAnnotatedActive: boolean
  readonly inspection: ScreenInspectionResult
  readonly signal: AbortSignal
}): Promise<{
  readonly screenshotRef?: ImageAttachmentRef
  readonly screenshotOmittedReason?: string
  readonly screenshotUnchanged: boolean
  readonly reusedAttachmentId?: string
  readonly activeGeometry?: CaptureGeometry
}> {
  const {
    ctx,
    states,
    captureStore,
    sessionId,
    targetKey,
    expectedGeneration,
    includeScreenshot,
    imageCapable,
    persistScreenshot,
    somAnnotatedActive,
    inspection,
    signal,
  } = options

  let screenshotRef: ImageAttachmentRef | undefined
  let screenshotOmittedReason: string | undefined
  let screenshotUnchanged = false
  let reusedAttachmentId: string | undefined
  let fused: CachedScreenshotEntry['fused']
  let encodedBytes: Uint8Array | undefined

  if (inspection.screenshotPng !== undefined && inspection.screenshotPng.byteLength > 0) {
    const { previous } = options
    if (includeScreenshot !== false) {
      if (!imageCapable) {
        screenshotOmittedReason = 'model_not_image_capable'
      } else if (persistScreenshot) {
        const desiredMode = options.useBudgetFrame === true ? 'budget' : 'standard'
        const rawAttachments = ctx.get('attachments')
        const sameTarget = previous !== undefined && Boolean(previous.somAnnotated) === somAnnotatedActive
          && previous.targetKey === targetKey && captureStore.getLastScreenshot(sessionId) === previous
        const modeMatches = previous !== undefined && (previous.fused?.mode === desiredMode
          || (desiredMode === 'standard' && previous.fused === undefined))
        const same = sameTarget && Boolean(previous.attachmentId) && modeMatches
        if (same && !options.requireReference) {
          screenshotUnchanged = true
          reusedAttachmentId = previous.attachmentId
          fused = previous.fused
        } else {
          const cached = sameTarget && rawAttachments !== undefined
            && previous.fused?.mode === desiredMode
            && previous.fused.owner === resolveAttachmentOwner(rawAttachments)
            ? previous.fused
            : undefined
          const outcome = await tryPersistScreenshot(
            ctx, states, inspection.screenshotPng, sessionId, expectedGeneration, signal, cached,
            options.compressLargePng === true,
            options.useBudgetFrame === true,
            inspection.captureGeometry
              ? { width: inspection.captureGeometry.outputWidth, height: inspection.captureGeometry.outputHeight }
              : undefined,
          )
          screenshotRef = outcome.ref
          screenshotOmittedReason = outcome.omittedReason
          encodedBytes = outcome.encodedBytes
          if (screenshotRef && outcome.owner && !somAnnotatedActive) {
            fused = { mode: desiredMode, owner: outcome.owner, ref: screenshotRef }
          }
        }
      }
    }
    assertSignalNotAborted(signal)
  }

  const reusedAttachmentSize = (
    screenshotUnchanged
    || (screenshotRef !== undefined && screenshotRef === options.previous?.fused?.ref)
  ) ? options.previous?.attachmentSize : undefined
  const resizedAttachmentSize = resolveResizedAttachmentSize(inspection.captureGeometry, {
    screenshotRef,
    encodedBytes,
    reusedAttachmentSize,
  })
  let activeGeometry: CaptureGeometry | undefined
  if (
    includeScreenshot !== false
    && inspection.captureGeometry !== undefined
    && (screenshotRef !== undefined || screenshotUnchanged || !persistScreenshot || inspection.screenshotPng === undefined)
    && screenshotOmittedReason === undefined
  ) {
    // Retain the physical origin of this capture even if the window moved since the last identical image.
    activeGeometry = resolveDisplayedCaptureGeometry(inspection.captureGeometry, {
      screenshotRef,
      encodedBytes,
      reusedAttachmentSize,
    })
  }

  const cachedGeometry = activeGeometry ?? inspection.captureGeometry
  const alignedLocalOcr = rescaleLocalOcrResult(options.localOcr, inspection.captureGeometry, cachedGeometry)
  commitAtomicFrame(captureStore, sessionId, {
    targetKey,
    geometry: activeGeometry,
    screenshotGeometry: cachedGeometry,
    png: inspection.screenshotPng,
    previous: options.previous,
    fused,
    localOcr: alignedLocalOcr,
    somAnnotated: somAnnotatedActive,
    attachmentId: options.useBudgetFrame === true && encodedBytes !== undefined
      ? undefined
      : (screenshotRef?.attachmentId ?? reusedAttachmentId),
    attachmentSize: resizedAttachmentSize,
  })

  return {
    ...pickDefined({ screenshotRef, screenshotOmittedReason, reusedAttachmentId, activeGeometry }),
    screenshotUnchanged,
  }
}

/**
 * Resolve source coordinates and base {@link CaptureGeometry} for `zoomRegion`, mapping nested `from_zoom` rectangles
 * back into the parent screenshot coordinate space when available.
 * @param captureStore - Session capture cache store.
 * @param sessionId - Root session identity.
 * @param targetKey - Normalized target key.
 * @param input - Caller zoom coordinates and `fromZoom` flag.
 * @returns Resolved `x1`, `y1`, `x2`, `y2`, and optional `sourceGeometry`.
 */
export function resolveZoomSourceCoords(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  targetKey: string,
  input: {
    readonly x1: number
    readonly y1: number
    readonly x2: number
    readonly y2: number
    readonly fromZoom?: boolean
  },
): {
  readonly x1: number
  readonly y1: number
  readonly x2: number
  readonly y2: number
  readonly sourceGeometry?: CaptureGeometry
} {
  const prevZoomGeom = input.fromZoom === true
    ? captureStore.getZoomGeometry(sessionId, targetKey)
    : undefined
  if (input.fromZoom === true && prevZoomGeom === undefined) {
    throw new ObservationError('INVALID_ACTION', 'observation: 目标没有可用的局部放大图，请先重新放大该目标。')
  }
  const screenGeom = captureStore.getGeometry(sessionId, targetKey)
  let reqX1 = input.x1
  let reqY1 = input.y1
  let reqX2 = input.x2
  let reqY2 = input.y2
  let sourceGeometry = screenGeom
  if (prevZoomGeom !== undefined) {
    if (screenGeom !== undefined && screenGeom.cropWidth >= 1 && screenGeom.cropHeight >= 1) {
      const p1 = mapImageCoordsToScreen(input.x1, input.y1, prevZoomGeom)
      const p2 = mapImageCoordsToScreen(input.x2, input.y2, prevZoomGeom)
      const clampCoord = (coord: number, origin: number, scale: number, limit: number): number => (
        Math.max(0, Math.min(limit, (coord - origin) * scale))
      )
      const invScaleX = screenGeom.outputWidth / screenGeom.cropWidth
      const invScaleY = screenGeom.outputHeight / screenGeom.cropHeight
      reqX1 = clampCoord(p1.x, screenGeom.captureLeft, invScaleX, screenGeom.outputWidth)
      reqY1 = clampCoord(p1.y, screenGeom.captureTop, invScaleY, screenGeom.outputHeight)
      reqX2 = clampCoord(p2.x, screenGeom.captureLeft, invScaleX, screenGeom.outputWidth)
      reqY2 = clampCoord(p2.y, screenGeom.captureTop, invScaleY, screenGeom.outputHeight)
      sourceGeometry = screenGeom
    } else {
      sourceGeometry = prevZoomGeom
    }
  }
  return { x1: reqX1, y1: reqY1, x2: reqX2, y2: reqY2, ...pickDefined({ sourceGeometry }) }
}

/**
 * Process a cropped zoom PNG through optional Vision Grounder, attachment persistence (or local OCR fallback),
 * and update the session screenshot cache with canonical {@link CaptureGeometry}.
 * @param options - Context, agent, caches, optional grounder/OCR providers, and zoom crop outputs.
 * @returns Optional persisted screenshot reference, OCR lines, Vision Grounder result, and canonical geometry.
 */
export async function processZoomMedia(options: {
  readonly ctx: Context
  readonly agent: Agent
  readonly states: ObservationStateRegistry
  readonly captureStore: ObservationCaptureStore
  readonly sessionId: SessionId
  readonly expectedGeneration: number
  readonly input: {
    readonly x1: number
    readonly y1: number
    readonly x2: number
    readonly y2: number
    readonly description?: string
    readonly query?: string
    readonly persistScreenshot?: boolean
  }
  readonly screenshotPng: Uint8Array | undefined
  readonly captureGeometry: CaptureGeometry | undefined
  readonly grounderProvider: VisionGrounderProvider | undefined
  readonly ocrProvider: OcrProvider | undefined
  readonly signal: AbortSignal
}): Promise<{
  readonly screenshotRef?: ImageAttachmentRef
  readonly ocrLines?: readonly OcrTextLine[]
  readonly grounded?: VisionGrounderResult
  readonly activeGeometry?: CaptureGeometry
}> {
  const {
    ctx, agent, states, captureStore, sessionId, expectedGeneration, input,
    screenshotPng, captureGeometry, grounderProvider, ocrProvider, signal,
  } = options

  let screenshotRef: ImageAttachmentRef | undefined
  let ocrLines: readonly OcrTextLine[] | undefined
  let grounded: VisionGrounderResult | undefined
  let activeGeometry = captureGeometry
  const groundingInstruction = (input.description ?? input.query)?.trim()

  if (screenshotPng !== undefined && screenshotPng.byteLength > 0) {
    if (groundingInstruction !== undefined && groundingInstruction.length > 0 && grounderProvider?.isConfigured() === true) {
      grounded = await grounderProvider.locate(
        {
          pngBytes: screenshotPng,
          instruction: groundingInstruction,
          fromZoom: {
            x: input.x1,
            y: input.y1,
            w: Math.max(1, input.x2 - input.x1),
            h: Math.max(1, input.y2 - input.y1),
          },
        },
        signal,
      )
    }
    // Only an explicit, valid confidence can justify omitting the crop from visual review.
    const groundedConfident = grounded?.ok === true && grounded.confidence !== undefined
      && grounded.confidence >= 0.8 && grounded.confidence <= 1
    const imageCapable = await isModelImageCapable(ctx, agent, signal)
    let encodedBytes: Uint8Array | undefined
    if (imageCapable) {
      if (input.persistScreenshot !== false && !groundedConfident) {
        const zoomSourceDims = captureGeometry !== undefined
          ? { width: captureGeometry.outputWidth, height: captureGeometry.outputHeight }
          : readEncodedImageDimensions(screenshotPng)
        const zoomOverBudget = zoomSourceDims !== undefined && !fitsDeepSeekBudget(zoomSourceDims.width, zoomSourceDims.height)
        const outcome = await tryPersistScreenshot(
          ctx,
          states,
          screenshotPng,
          sessionId,
          expectedGeneration,
          signal,
          undefined,
          false,
          zoomOverBudget,
          zoomSourceDims,
        )
        screenshotRef = outcome.ref
        encodedBytes = outcome.encodedBytes
      }
    } else if (ocrProvider !== undefined) {
      const ocrOut = await ocrProvider.recognizePng(screenshotPng, signal).catch((error: unknown) => {
        if (!signal.aborted && !isAbortOrTimeoutError(error)) {
          ctx.logger.warn('observation: zoom fallback OCR failed: %s', sanitizeSecurityError(error))
        }
        return undefined
      })
      if (ocrOut?.ok) ocrLines = ocrOut.lines
    }
    assertSignalNotAborted(signal)
    activeGeometry = resolveDisplayedCaptureGeometry(captureGeometry, { screenshotRef, encodedBytes })
    commitZoomPreviewFrame(captureStore, sessionId, screenshotPng, {
      attachmentId: encodedBytes !== undefined ? undefined : screenshotRef?.attachmentId,
      attachmentSize: resolveResizedAttachmentSize(captureGeometry, { screenshotRef, encodedBytes }),
      geometry: activeGeometry,
    })
  }

  return pickDefined({ screenshotRef, ocrLines, grounded, activeGeometry })
}
