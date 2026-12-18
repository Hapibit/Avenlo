/**
 * Low-latency Skydive observe-act fusion helpers:
 * 1. Step-level `128x128` ROI / `64x36` luma visual-change early-stop for speculative keyboard batches;
 * 2. Post-action Cruise JPEG screenshot fusion (`return_screenshot: 'cruise' | 'standard'`),
 *    collapsing `act -> observe_screen -> act` (2 LLM round trips) into a single turn.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-fast-act
 */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { normalizeObservationTarget } from './consent.ts'
import { computeLumaMadScore, WATCH_THUMB_BYTES } from './ambient-sense.ts'
import { filterTargetWindows } from './backend.ts'
import { rescaleLocalOcrResult, rescaleOcrLinesToGeometry } from './capture-geometry-utils.ts'
import { clampInt, pickDefined, runWithAbortSignal } from './internal-utils.ts'
import { parseScreenScope } from './screen-target.ts'
import {
  recordInspectionSecurityGuards,
  resolveSecurityWindowIdentity,
  scheduleBackgroundSecurityUiScan,
  type SkydiveSecurityGuardSink,
} from './skydive-security.ts'
import type { ObservationStateRegistry } from './state.ts'
import {
  applyLocalOcrAndFusion,
  cacheLastScreenshot,
  resolveDisplayedCaptureGeometry,
  resolveResizedAttachmentSize,
  scopeScreenInspection,
  SCREENSHOT_CACHE_TTL_MS,
  type CachedScreenshotEntry,
  type ObservationCaptureStore,
} from './tools-capture.ts'
import { sameRoiBounds, type ActionVerificationBaseline } from './tools-verify-roi.ts'
import type {
  CaptureGeometry,
  ObservationAtomicAction,
  ObservationBackend,
  ObservationControlReceipt,
  ObservedWindow,
  OcrProvider,
  StableWindowHandle,
} from './types.ts'
import { assertSignalNotAborted, detectImageMediaType, waitWithAbortSignal } from './ui-tree-utils.ts'

/** Screenshot return mode supported by fused `avenlo_observe_act` calls. */
export type FusedScreenshotMode = 'none' | 'cruise' | 'standard'

/** Default long-edge pixel cap for lightweight Skydive Cruise JPEG post-action frames. */
export const CRUISE_SCREENSHOT_MAX_DIMENSION = 896
/** Maximum byte budget for inline Cruise JPEG encoding (`190 KiB`). */
export const CRUISE_JPEG_MAX_BYTES = 190 * 1024
/** Default settle wait after normal keyboard/click actions before capturing a fused frame (ms). */
export const DEFAULT_FUSED_SETTLE_MS = 45
/** Default settle wait after `open_url` before capturing a fused browser frame (ms). */
export const DEFAULT_OPEN_URL_SETTLE_MS = 280
/** Default inter-key cadence for fast keyboard batches in Skydive (ms). */
export const DEFAULT_SKYDIVE_INTER_KEY_MS = 45
/** Minimum normalized grayscale MAD confirming visible screen movement between batched keys. */
export const BATCH_STEP_VISUAL_CHANGE_THRESHOLD = 0.004
/** Inline wait cap (ms) for security OCR during fused `imageCapable` Cruise JPEG return (remaining OCR finishes async). */
export const FUSED_SECURITY_OCR_TIMEOUT_MS = 40
/** Maximum age in milliseconds for reusing unchanged-frame OCR without re-running local recognition. */
const FUSED_UNCHANGED_OCR_TTL_MS = 1_500

function isWithinFusedOcrSecurityTtl(previous: CachedScreenshotEntry | undefined): boolean {
  if (previous === undefined) return false
  const capturedAtMs = previous.geometry?.capturedAt !== undefined
    ? Date.parse(previous.geometry.capturedAt)
    : previous.expiresAt - SCREENSHOT_CACHE_TTL_MS
  const ageMs = Date.now() - capturedAtMs
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= FUSED_UNCHANGED_OCR_TTL_MS
}

interface AttachmentEncoderService {
  encodePreviewJpeg?(bytes: Uint8Array, maxBytes: number): Promise<Uint8Array | undefined>
  saveImage?(input: { readonly data: Uint8Array; readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; readonly name: string }): Promise<ImageAttachmentRef>
}

/**
 * Parse the optional `return_screenshot` / `returnScreenshot` parameter on `avenlo_observe_act`,
 * defaulting to `'cruise'` on non-dry-run Skydive turns (excluding pure `wait` actions).
 * @param explicit - Explicit parameter value from the tool call, if any.
 * @param options - Context flags determining Skydive default behavior.
 * @returns Normalized {@link FusedScreenshotMode}.
 */
export function resolveFusedScreenshotMode(
  explicit: string | undefined,
  options: { readonly skydive: boolean; readonly dryRun: boolean; readonly actionKind: string; readonly redirected: boolean },
): FusedScreenshotMode {
  if (options.dryRun || options.redirected) return 'none'
  if (explicit === 'none' || explicit === 'cruise' || explicit === 'standard') return explicit
  return options.skydive && options.actionKind !== 'wait' ? 'cruise' : 'none'
}

/**
 * Clamp optional inter-key step cadence for speculative batches (`20..500 ms`).
 * @param rawMs - Requested inter-key delay in milliseconds.
 * @param fallbackMs - Default when `rawMs` is omitted (`0` disables artificial pause).
 * @returns Clamped integer milliseconds.
 */
export function resolveBatchInterKeyMs(rawMs: number | undefined, fallbackMs = 0): number {
  if (rawMs === undefined || !Number.isFinite(rawMs)) return Math.max(0, Math.trunc(fallbackMs))
  return clampInt(rawMs, 20, 500)
}

/**
 * Determine whether a `batch` should perform fast step-level visual-change early stopping.
 * Enabled explicitly via `stop_on_no_change=true`, or automatically for Skydive multi-key batches
 * (`>= 2` pure `press_key` steps) unless explicitly disabled with `stop_on_no_change=false`.
 * @param explicit - Explicit boolean flag from tool arguments.
 * @param skydive - Whether the current turn is a Skydive desktop turn.
 * @param steps - Validated atomic steps in the batch.
 * @returns `true` when step-level ROI/luma early stopping should guard the batch.
 */
export function shouldEnableBatchStopOnNoChange(
  explicit: boolean | undefined,
  skydive: boolean,
  steps: readonly ObservationAtomicAction[],
): boolean {
  return steps.length >= 2 && (explicit ?? (skydive && steps.every(step => step.kind === 'press_key')))
}

/**
 * Compare matching bounded action samples only. A missing sample is not evidence of progress.
 * @param before - Pre-action visual verification baseline.
 * @param after - Post-action visual verification probe.
 * @returns Normalized grayscale MAD score in `[0, 1]`, or `undefined` when samples are missing or mismatched.
 */
export function compareBatchStepVisualProbes(
  before: ActionVerificationBaseline,
  after: ActionVerificationBaseline,
): number | undefined {
  if (before.roi !== undefined && after.roi !== undefined) {
    if (before.roiPoint?.x !== after.roiPoint?.x || before.roiPoint?.y !== after.roiPoint?.y
      || !sameRoiBounds(before.roi, after.roi)) return undefined
    return computeLumaMadScore(before.roi.luma, after.roi.luma)
  }
  return before.luma?.byteLength === WATCH_THUMB_BYTES && after.luma?.byteLength === WATCH_THUMB_BYTES
    ? computeLumaMadScore(before.luma, after.luma)
    : undefined
}

/** Output returned by {@link captureFusedPostActionScreenshot}. */
export interface FusedPostActionScreenshotOutcome {
  readonly screenshotRef?: ImageAttachmentRef
  readonly postSha256?: string
  readonly captureGeometry?: CaptureGeometry
  readonly fusedCaptureMs: number
  readonly fusedScreenshotMode: FusedScreenshotMode
  readonly omittedReason?: string
}

const STANDARD_JPEG_MAX_BYTES = 260 * 1024

async function encodeFrame(ctx: Context, attachments: AttachmentEncoderService, raw: Uint8Array, mode: FusedScreenshotMode) {
  const mediaType = detectImageMediaType(raw) ?? 'image/png'
  const maxBytes = mode === 'cruise'
    ? CRUISE_JPEG_MAX_BYTES
    : (mode === 'standard' && raw.byteLength > STANDARD_JPEG_MAX_BYTES ? STANDARD_JPEG_MAX_BYTES : undefined)
  if (maxBytes !== undefined && mediaType === 'image/png' && attachments.encodePreviewJpeg !== undefined) {
    try {
      const data = await attachments.encodePreviewJpeg(raw, maxBytes)
      if (data && data.byteLength > 0 && data.byteLength <= maxBytes && detectImageMediaType(data) === 'image/jpeg') {
        return { data, mediaType: 'image/jpeg' as const }
      }
    } catch (error: unknown) {
      ctx.logger.debug('skydive-fast-act: JPEG preview encode fallback to PNG: %s', error instanceof Error ? error.message : String(error))
    }
  }
  return { data: raw, mediaType }
}

/**
 * Capture a lightweight post-action Cruise JPEG (or Standard) screenshot immediately after
 * `avenlo_observe_act` finishes, skipping UIA tree crawling so the model sees the updated screen
 * in the exact same tool turn.
 * @param options - Runtime context, action completion time, backend, capture store, authorized target, and mode.
 * @returns Persisted attachment ref (when image-capable), updated geometry, and timing metrics.
 */
export async function captureFusedPostActionScreenshot(options: {
  readonly ctx: Context
  readonly startedAt: number
  readonly sessionId: SessionId
  readonly backend: ObservationBackend
  readonly captureStore: ObservationCaptureStore
  readonly guardStore?: SkydiveSecurityGuardSink
  readonly states?: ObservationStateRegistry
  readonly skydive?: boolean
  readonly ocrProvider?: OcrProvider
  readonly targetLabel: string
  readonly actionKind: string
  readonly mode: Exclude<FusedScreenshotMode, 'none'>
  readonly settleMs?: number
  readonly securityOcrTimeoutMs?: number
  readonly onSecurityScanned?: (sessionId: SessionId, targetLabel: string) => void
  readonly signal: AbortSignal
}): Promise<FusedPostActionScreenshotOutcome> {
  const { ctx, startedAt, sessionId, backend, captureStore, guardStore, ocrProvider, targetLabel, actionKind, mode, signal } = options
  const omitted = (omittedReason: string): FusedPostActionScreenshotOutcome => ({
    fusedCaptureMs: Math.round(performance.now() - startedAt), fusedScreenshotMode: mode, omittedReason,
  })
  const attachments = ctx.get('attachments') as AttachmentEncoderService | undefined
  if (attachments?.saveImage === undefined) return omitted('attachments_unavailable')
  const defaultSettle = actionKind === 'open_url' ? DEFAULT_OPEN_URL_SETTLE_MS : DEFAULT_FUSED_SETTLE_MS
  const settleMs = options.settleMs !== undefined && Number.isFinite(options.settleMs)
    ? clampInt(options.settleMs, 0, 1500)
    : defaultSettle
  // Model capability and consent checks already overlap the post-input settle interval.
  const remaining = settleMs - (performance.now() - startedAt)
  if (remaining > 0) await waitWithAbortSignal(Math.ceil(remaining), signal)
  assertSignalNotAborted(signal)

  const maxDimension = mode === 'cruise' ? CRUISE_SCREENSHOT_MAX_DIMENSION : 1568
  const inspection = await runWithAbortSignal(signal, () =>
    backend.inspectScreen(
      {
        target: targetLabel,
        includeScreenshot: true,
        includeUiTree: false,
        maxDimension,
      },
      signal,
    ),
  )
  assertSignalNotAborted(signal)
  const targetKey = normalizeObservationTarget(targetLabel).key
  if (normalizeObservationTarget(inspection.target).key !== targetKey) return omitted('target_mismatch')
  const scoped = scopeScreenInspection({
    targetLabel,
    includeUiTree: false,
    normalizedUiQuery: undefined,
    inspection,
  })
  if (scoped.targetMismatch) return omitted('target_mismatch')
  const rawBytes = inspection.screenshotPng
  if (rawBytes === undefined || rawBytes.byteLength === 0) return omitted('empty_screenshot')
  const postSha256 = createHash('sha256').update(rawBytes).digest('hex')

  // Reuse expensive derived data only after a fresh, authorized, byte-exact capture.
  const previous = captureStore.matchScreenshot(sessionId, targetKey, rawBytes)
  const reused = previous?.fused?.owner === attachments && previous.fused.mode === mode ? previous.fused.ref : undefined
  const ocrBudgetMs = options.securityOcrTimeoutMs !== undefined && Number.isFinite(options.securityOcrTimeoutMs)
    ? clampInt(options.securityOcrTimeoutMs, 1, 5_000)
    : FUSED_SECURITY_OCR_TIMEOUT_MS
  const hasInlineOcr = (inspection.ocrLines?.length ?? 0) > 0
  const cachedOcr = previous?.localOcr
  const reusableOcr = cachedOcr !== undefined
    && ocrProvider !== undefined
    && cachedOcr.provider === ocrProvider
    && isWithinFusedOcrSecurityTtl(previous)
    ? cachedOcr
    : undefined
  const skipAsyncOcr = hasInlineOcr || ocrProvider === undefined || reusableOcr !== undefined
  const ocrDeadline = performance.now() + ocrBudgetMs
  const ocrPromise = skipAsyncOcr
    ? undefined
    : applyLocalOcrAndFusion({
      priorOcr: undefined,
      imageCapable: true,
      targetLabel,
      includeUiTree: false,
      inspection,
      scopedActiveWindow: scoped.scopedActiveWindow,
      scopedUiTree: undefined,
      ocrProvider,
      grounderProvider: undefined,
      signal,
      logger: ctx.logger,
    })
  // Prevent unhandledRejection if encodeFrame/saveImage aborts before Promise.race consumes ocrPromise.
  void ocrPromise?.catch(() => undefined)
  const encoded = reused ? undefined : await encodeFrame(ctx, attachments, rawBytes, mode)
  assertSignalNotAborted(signal)
  let screenshotRef = reused
  if (encoded) {
    const { data, mediaType } = encoded
    const ext = mediaType === 'image/jpeg' ? 'jpg' : (mediaType === 'image/webp' ? 'webp' : 'png')
    const save = attachments.saveImage.bind(attachments)
    screenshotRef = await runWithAbortSignal(signal, () => save({ data, mediaType, name: `avenlo-skydive-act.${ext}` }))
  }
  if (!screenshotRef) return omitted('attachments_unavailable')
  assertSignalNotAborted(signal)

  type FusedOcrResult = Awaited<ReturnType<typeof applyLocalOcrAndFusion>>
  let fusedOcr: FusedOcrResult | undefined
  let ocrTimedOut = false
  if (ocrPromise === undefined) {
    if (hasInlineOcr && inspection.ocrLines !== undefined) {
      fusedOcr = {
        securityOcrLines: inspection.ocrLines,
        securityOcrFullText: inspection.ocrLines.map(line => line.text).join('\n'),
      }
    } else if (reusableOcr !== undefined) {
      fusedOcr = {
        localOcr: reusableOcr,
        securityOcrLines: reusableOcr.lines,
        securityOcrFullText: reusableOcr.fullText,
      }
    }
  } else {
    const remainingOcrMs = Math.max(0, Math.ceil(ocrDeadline - performance.now()))
    let ocrWaitTimer: ReturnType<typeof setTimeout> | undefined
    try {
      const settled = await Promise.race([
        ocrPromise.then(result => ({ kind: 'done' as const, result })),
        new Promise<{ readonly kind: 'timeout' }>((resolve) => {
          ocrWaitTimer = setTimeout(() => { resolve({ kind: 'timeout' }) }, remainingOcrMs)
          ocrWaitTimer.unref()
        }),
      ])
      if (settled.kind === 'done') {
        fusedOcr = settled.result
      } else {
        ocrTimedOut = true
      }
    } finally {
      if (ocrWaitTimer !== undefined) clearTimeout(ocrWaitTimer)
    }
  }
  assertSignalNotAborted(signal)

  // Establish one canonical geometry reflecting only genuine attachment/preview downscaling.
  const encodedBytes = encoded && encoded.data !== rawBytes ? encoded.data : undefined
  const reusedAttachmentSize = reused !== undefined ? previous?.attachmentSize : undefined
  const resizedAttachmentSize = resolveResizedAttachmentSize(inspection.captureGeometry, {
    screenshotRef,
    encodedBytes,
    reusedAttachmentSize,
  })
  const geometry = resolveDisplayedCaptureGeometry(inspection.captureGeometry, {
    screenshotRef,
    encodedBytes,
    reusedAttachmentSize,
  })
  captureStore.mergeLastWindows(sessionId, scoped.scopedWindows, scoped.scopedActiveWindow)
  if (geometry !== undefined) captureStore.setTargetGeometry(sessionId, targetKey, geometry)
  else captureStore.deleteTargetGeometry(sessionId, targetKey)
  const fusedCacheMeta = { owner: attachments, mode, ref: screenshotRef }
  const cachedAttachmentId = encoded ? (encoded.data === rawBytes ? screenshotRef.attachmentId : undefined) : previous?.attachmentId
  const alignedLocalOcr = rescaleLocalOcrResult(fusedOcr?.localOcr, inspection.captureGeometry, geometry)
  const alignedSecurityOcrLines = alignedLocalOcr !== undefined
    ? alignedLocalOcr.lines
    : rescaleOcrLinesToGeometry(
      fusedOcr?.securityOcrLines ?? inspection.ocrLines,
      inspection.captureGeometry,
      geometry,
    )
  cacheLastScreenshot(captureStore, sessionId, rawBytes, {
    previous, targetKey, localOcr: alignedLocalOcr,
    fused: fusedCacheMeta,
    attachmentId: cachedAttachmentId,
    attachmentSize: resizedAttachmentSize,
    geometry,
  })
  const activeWindowId = resolveSecurityWindowIdentity({
    captureStore,
    sessionId,
    targetKey,
    targetLabel,
    ...pickDefined({ observedWindow: scoped.scopedActiveWindow }),
  })
  if (guardStore !== undefined) {
    recordInspectionSecurityGuards({
      guardStore,
      sessionId,
      targetKey,
      targetLabel,
      activeWindowId,
      preserveSecurityCoverage: !ocrTimedOut,
      ...pickDefined({
        sanitizedTree: scoped.sanitizedTree,
        ocrLines: alignedSecurityOcrLines,
        activeWindow: scoped.scopedActiveWindow,
        captureGeometry: geometry,
      }),
      targetMismatch: scoped.targetMismatch,
      hasUiQuery: false,
    })
  }
  if (ocrTimedOut && ocrPromise !== undefined) {
    const pendingShot = captureStore.getLastScreenshot(sessionId)
    void ocrPromise.then((lateOcr) => {
      // Identical pixels do not prove this is still the same capture after an interrupt or a new input.
      if (signal.aborted || pendingShot?.fused !== fusedCacheMeta || captureStore.getLastScreenshot(sessionId) !== pendingShot) return
      const alignedLateLocal = rescaleLocalOcrResult(lateOcr.localOcr, inspection.captureGeometry, geometry)
      const alignedLateSecurity = rescaleOcrLinesToGeometry(lateOcr.securityOcrLines, inspection.captureGeometry, geometry)
      cacheLastScreenshot(captureStore, sessionId, pendingShot.png, {
        previous: pendingShot,
        targetKey,
        localOcr: alignedLateLocal,
        fused: fusedCacheMeta,
        attachmentId: cachedAttachmentId,
        attachmentSize: resizedAttachmentSize,
        geometry,
      })
      if (guardStore !== undefined && alignedLateSecurity !== undefined && alignedLateSecurity.length > 0) {
        recordInspectionSecurityGuards({
          guardStore,
          sessionId,
          targetKey,
          targetLabel,
          activeWindowId,
          preserveSecurityCoverage: true,
          ...pickDefined({
            sanitizedTree: scoped.sanitizedTree,
            ocrLines: alignedLateSecurity,
            activeWindow: scoped.scopedActiveWindow,
            captureGeometry: geometry,
          }),
          targetMismatch: scoped.targetMismatch,
          hasUiQuery: false,
        })
      }
    }).catch((error: unknown) => {
      if (!signal.aborted) {
        ctx.logger.debug('skydive-fast-act: background security OCR failed: %s', error instanceof Error ? error.message : String(error))
      }
    })
  }

  if (options.skydive === true && guardStore !== undefined) {
    scheduleBackgroundSecurityUiScan({
      backend,
      captureStore,
      guardStore,
      ...(options.states === undefined ? {} : { states: options.states }),
      sessionId,
      targetLabel,
      signal,
      logger: ctx.logger,
      ...(options.onSecurityScanned === undefined ? {} : { onScanned: options.onSecurityScanned }),
    })
  }
  return {
    screenshotRef,
    postSha256,
    ...(geometry === undefined ? {} : { captureGeometry: geometry }),
    fusedCaptureMs: Math.round(performance.now() - startedAt),
    fusedScreenshotMode: mode,
  }
}

/**
 * Merge fused post-action screenshot diagnostics cleanly onto an {@link ObservationControlReceipt}
 * without mutating the original receipt object.
 * @param receipt - Base receipt produced by desktop control execution.
 * @param fused - Outcome returned by {@link captureFusedPostActionScreenshot}.
 * @returns Augmented receipt including timing and optional capture geometry.
 */
export function attachFusedScreenshotMeta(
  receipt: ObservationControlReceipt,
  fused: FusedPostActionScreenshotOutcome,
): ObservationControlReceipt {
  return {
    ...receipt,
    fusedScreenshotMode: fused.fusedScreenshotMode,
    fusedCaptureMs: fused.fusedCaptureMs,
    ...(fused.captureGeometry === undefined ? {} : { captureGeometry: fused.captureGeometry }),
    ...(fused.omittedReason === undefined ? {} : { fusedScreenshotOmittedReason: fused.omittedReason }),
  }
}

/**
 * Resolve a verified {@link StableWindowHandle} for a Skydive target window using cached UI tree,
 * screenshot geometry + window list, or the latest observed `activeWindow` snapshot for `targetKey`,
 * allowing Skydive visual-only loops (`include_ui_tree=false`) without forcing slow UIA crawls.
 * @param input - Cached tree, geometry, window list, and latest observed snapshot for the session.
 * @returns Verified window handle or `undefined` when the target window has not been observed.
 */
export function resolveSkydiveWindowHandle(input: {
  readonly targetKey: string
  readonly targetLabel?: string
  readonly cachedHandle?: StableWindowHandle
  readonly geometry?: CaptureGeometry
  readonly lastWindows: readonly ObservedWindow[]
  readonly snapshot?: { readonly target: string; readonly activeWindow?: ObservedWindow }
}): StableWindowHandle | undefined {
  if (input.cachedHandle !== undefined) return input.cachedHandle
  const toHandle = (win: ObservedWindow): StableWindowHandle | undefined => {
    if (win.id <= 0 || win.windowId === undefined || win.windowId.length === 0) return undefined
    return {
      windowId: win.windowId,
      pid: win.id,
      processName: win.processName,
      exePath: win.exePath ?? '',
      lastTitle: win.title,
      isForeground: win.isForeground === true,
    }
  }
  const geo = input.geometry
  if (geo?.pid && geo.hwnd) {
    const windowId = String(geo.hwnd)
    const matched = input.lastWindows.find(w => w.id === geo.pid && w.windowId === windowId)
    if (matched !== undefined) return toHandle(matched)
    const snapWin = input.snapshot?.activeWindow
    if (snapWin !== undefined && snapWin.id === geo.pid && snapWin.windowId === windowId) {
      return toHandle(snapWin)
    }
  }
  const snap = input.snapshot
  const snapActiveWin = snap?.activeWindow
  if (snap !== undefined && snapActiveWin !== undefined) {
    try {
      if (normalizeObservationTarget(snap.target).key === input.targetKey) {
        const direct = toHandle(snapActiveWin)
        if (direct !== undefined) return direct
        const byPid = input.lastWindows.find(w =>
          w.id === snapActiveWin.id && w.windowId !== undefined && w.windowId.length > 0)
        if (byPid !== undefined) return toHandle(byPid)
      }
    } catch {
      return undefined
    }
  }
  if (input.targetLabel !== undefined && parseScreenScope(input.targetLabel) === undefined && input.lastWindows.length > 0) {
    const matches = filterTargetWindows(input.lastWindows, input.targetLabel)
    const chosen = matches.find(win => win.isForeground === true) ?? matches[0]
    if (chosen !== undefined) {
      const handle = toHandle(chosen)
      if (handle !== undefined) return handle
    }
  }
  return undefined
}
