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
import {
  readEncodedImageDimensions,
  rescaleLocalOcrResult,
  rescaleOcrLinesToGeometry,
  type EncodedImageDimensions,
} from './capture-geometry-utils.ts'
import { clampInt, pickDefined, runWithAbortSignal } from './internal-utils.ts'
import { parseScreenScope } from './screen-target.ts'
import {
  recordInspectionSecurityGuards,
  resolveSecurityWindowIdentity,
  scheduleBackgroundSecurityUiScan,
  type SkydiveSecurityGuardSink,
} from './skydive-security.ts'
import type { ObservationStateRegistry } from './state.ts'
import { commitAtomicFrame } from './frame-snapshot.ts'
import {
  applyLocalOcrAndFusion,
  attachBackgroundObserveOcr,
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

/** Default long-edge pixel cap for lightweight Skydive Cruise JPEG post-action frames (aligned with Turn-1 initial frame). */
export const CRUISE_SCREENSHOT_MAX_DIMENSION = 1280
/** Maximum byte budget for inline Cruise JPEG encoding (`240 KiB`). */
export const CRUISE_JPEG_MAX_BYTES = 240 * 1024
/** Default settle wait after normal keyboard/click actions before capturing a fused frame (ms). */
export const DEFAULT_FUSED_SETTLE_MS = 25
/** Maximum adaptive settle budget (ms) for Chromium/Electron/Web UI transitions (early-exits on ROI/focus change). */
export const HEAVY_WEB_FUSED_SETTLE_MS = 110
/** Maximum adaptive settle budget (ms) for JVM/Swing/heavy IDE UI transitions such as IntelliJ IDEA (early-exits on ROI/focus change). */
export const HEAVY_IDE_FUSED_SETTLE_MS = 180
/** Default settle wait after `open_url` before capturing a fused browser frame (ms). */
export const DEFAULT_OPEN_URL_SETTLE_MS = 280

const UI_TRANSITION_SETTLE_ACTIONS = new Set([
  'click',
  'double_click',
  'triple_click',
  'hotkey',
  'press_key',
])

const HEAVY_IDE_PROCESS_RE = new RegExp(
  '^(?:idea64|idea|pycharm64|pycharm|webstorm64|webstorm|goland64|goland|clion64|clion'
  + '|rider64|rider|phpstorm64|phpstorm|rubymine64|rubymine|datagrip64|datagrip'
  + '|studio64|eclipse|devenv|javaw)$',
  'iu',
)

const HEAVY_WEB_APP_PROCESS_RE = new RegExp(
  '^(?:chrome|msedge|firefox|brave|vivaldi|arc|opera|code|cursor|windsurf'
  + '|electron|feishu|lark|wechat|weixin|dingtalk|slack|discord|notion|obsidian|figma)$',
  'iu',
)

function extractLeadingProcessToken(rawProcessName?: string, activeWindowLabel?: string): string {
  const direct = rawProcessName?.trim().replace(/\.exe$/iu, '') ?? ''
  if (direct.length > 0) {
    const slash = Math.max(direct.lastIndexOf('\\'), direct.lastIndexOf('/'))
    return (slash >= 0 ? direct.slice(slash + 1) : direct).trim().toLowerCase()
  }
  const match = activeWindowLabel === undefined
    ? null
    : /^\[([A-Za-z0-9][A-Za-z0-9._-]{0,63})\]/u.exec(activeWindowLabel.trim())
  return (match?.[1]?.replace(/\.exe$/iu, '') ?? '').trim().toLowerCase()
}

/**
 * Resolve the post-action UI settle budget (ms) before capturing a fused screenshot.
 * Honors explicit `settleMs` verbatim, preserves `25 ms` for lightweight/native apps and typing/scrolling,
 * and allocates bounded adaptive budgets for heavy IDEs (`180 ms`) and browsers/Electron (`110 ms`).
 */
export function resolveAdaptiveFusedSettleMs(input: {
  readonly actionKind: string
  readonly explicitSettleMs?: number
  readonly activeProcessName?: string
  readonly activeWindowLabel?: string
}): number {
  if (input.explicitSettleMs !== undefined && Number.isFinite(input.explicitSettleMs)) {
    return clampInt(input.explicitSettleMs, 0, 1500)
  }
  if (input.actionKind === 'open_url') return DEFAULT_OPEN_URL_SETTLE_MS
  if (!UI_TRANSITION_SETTLE_ACTIONS.has(input.actionKind)) return DEFAULT_FUSED_SETTLE_MS
  const proc = extractLeadingProcessToken(input.activeProcessName, input.activeWindowLabel)
  if (proc.length === 0) return DEFAULT_FUSED_SETTLE_MS
  if (HEAVY_IDE_PROCESS_RE.test(proc)) return HEAVY_IDE_FUSED_SETTLE_MS
  if (HEAVY_WEB_APP_PROCESS_RE.test(proc)) return HEAVY_WEB_FUSED_SETTLE_MS
  return DEFAULT_FUSED_SETTLE_MS
}
/** Default inter-key cadence for fast keyboard batches in Skydive (ms). */
export const DEFAULT_SKYDIVE_INTER_KEY_MS = 45
/** Minimum normalized grayscale MAD confirming visible screen movement between batched keys. */
export const BATCH_STEP_VISUAL_CHANGE_THRESHOLD = 0.004
/** Inline wait cap (ms) for security OCR during fused `imageCapable` Cruise JPEG return (remaining OCR finishes async). */
export const FUSED_SECURITY_OCR_TIMEOUT_MS = 25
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
const NAVIGATION_EARLY_STOP_KEYS = new Set([
  'arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'up', 'down', 'left', 'right',
  'pageup', 'pagedown', 'home', 'end', 'space', 'tab', 'enter', 'escape', 'backspace', 'delete',
])

export function shouldEnableBatchStopOnNoChange(
  explicit: boolean | undefined,
  skydive: boolean,
  steps: readonly ObservationAtomicAction[],
): boolean {
  return steps.length >= 2 && (
    explicit ?? (skydive && steps.every(step => step.kind === 'press_key'
      && NAVIGATION_EARLY_STOP_KEYS.has(step.key === ' ' ? 'space' : step.key.trim().toLowerCase())))
  )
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
  readonly rawDimensions?: EncodedImageDimensions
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
    const retryBudget = raw.byteLength > 512 * 1024 ? 384 * 1024 : undefined
    const budgets = retryBudget !== undefined && retryBudget > maxBytes ? [maxBytes, retryBudget] : [maxBytes]
    for (const budget of budgets) {
      try {
        const data = await attachments.encodePreviewJpeg(raw, budget)
        if (data && data.byteLength > 0 && data.byteLength <= budget && detectImageMediaType(data) === 'image/jpeg') {
          return { data, mediaType: 'image/jpeg' as const }
        }
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error)
        ctx.logger.debug('skydive-fast-act: JPEG preview encode fallback (%dB): %s', budget, msg)
      }
    }
    if (raw.byteLength > 512 * 1024) {
      ctx.logger.warn('skydive-fast-act: falling back to oversized PNG (%d bytes)', raw.byteLength)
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
  readonly maxDimension?: number
  readonly settleMs?: number
  readonly settleWait?: Promise<void>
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
  const fgProcessName = captureStore.getLastWindows(sessionId).find(w => w.isForeground === true)?.processName
  const settleMs = resolveAdaptiveFusedSettleMs({
    actionKind,
    ...(options.settleMs === undefined ? {} : { explicitSettleMs: options.settleMs }),
    ...(fgProcessName === undefined ? {} : { activeProcessName: fgProcessName }),
  })
  // Model capability and consent checks already overlap the post-input settle interval.
  if (options.settleWait !== undefined) {
    await options.settleWait
  } else {
    const remaining = settleMs - (performance.now() - startedAt)
    if (remaining > 0) await waitWithAbortSignal(Math.ceil(remaining), signal)
  }
  assertSignalNotAborted(signal)

  const maxDimension = options.maxDimension !== undefined && Number.isFinite(options.maxDimension) && options.maxDimension > 0
    ? Math.trunc(options.maxDimension)
    : (mode === 'cruise' ? CRUISE_SCREENSHOT_MAX_DIMENSION : 1568)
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
  const rawDimensions = readEncodedImageDimensions(rawBytes)
    ?? (inspection.captureGeometry !== undefined
      ? { width: inspection.captureGeometry.outputWidth, height: inspection.captureGeometry.outputHeight }
      : undefined)
  // Reuse expensive derived data only after a fresh, authorized, byte-exact capture.
  const previous = captureStore.matchScreenshot(sessionId, targetKey, rawBytes)
  const postSha256 = previous?.sha256 ?? createHash('sha256').update(rawBytes).digest('hex')
  const reused = previous?.fused?.owner === attachments && previous.fused.mode === mode ? previous.fused.ref : undefined
  const ocrBudgetMs = options.securityOcrTimeoutMs !== undefined && Number.isFinite(options.securityOcrTimeoutMs)
    ? clampInt(options.securityOcrTimeoutMs, 1, 5_000)
    : FUSED_SECURITY_OCR_TIMEOUT_MS
  const hasInlineOcr = (inspection.ocrLines?.length ?? 0) > 0
  const effectiveOcrProvider = options.skydive === true ? undefined : ocrProvider
  const cachedOcr = previous?.localOcr
  const reusableOcr = cachedOcr !== undefined
    && ocrProvider !== undefined
    && cachedOcr.provider === ocrProvider
    && isWithinFusedOcrSecurityTtl(previous)
    ? cachedOcr
    : undefined
  const skipAsyncOcr = hasInlineOcr || effectiveOcrProvider === undefined || reusableOcr !== undefined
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
      ocrProvider: effectiveOcrProvider,
      grounderProvider: undefined,
      signal,
      ocrBudgetMs,
      logger: ctx.logger,
    })
  // Prevent unhandledRejection if encodeFrame/saveImage aborts before ocrPromise is awaited.
  void ocrPromise?.then((res) => { void res.pendingOcrPromise?.catch(() => undefined) }, () => undefined)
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
    fusedOcr = await ocrPromise
  }
  const ocrTimedOut = fusedOcr?.pendingOcrPromise !== undefined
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
  commitAtomicFrame(captureStore, sessionId, {
    targetKey,
    geometry,
    png: rawBytes,
    previous,
    sha256: postSha256,
    localOcr: alignedLocalOcr,
    fused: fusedCacheMeta,
    attachmentId: cachedAttachmentId,
    attachmentSize: resizedAttachmentSize,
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
  attachBackgroundObserveOcr({
    pendingOcrPromise: fusedOcr?.pendingOcrPromise,
    captureStore,
    sessionId,
    targetKey,
    expectedFused: fusedCacheMeta,
    signal,
    logger: ctx.logger,
    ...pickDefined({ baseGeometry: inspection.captureGeometry, displayedGeometry: geometry }),
    onLateOcr: (late) => {
      if (guardStore === undefined) return
      recordInspectionSecurityGuards({
        guardStore,
        sessionId,
        targetKey,
        targetLabel,
        activeWindowId,
        preserveSecurityCoverage: true,
        ...pickDefined({
          sanitizedTree: scoped.sanitizedTree,
          ocrLines: late.lines,
          activeWindow: scoped.scopedActiveWindow,
          captureGeometry: geometry,
        }),
        targetMismatch: scoped.targetMismatch,
        hasUiQuery: false,
      })
    },
  })

  if (
    options.skydive === true
    && guardStore !== undefined
    && guardStore.hasSecurityUiCoverage?.(captureStore, sessionId, targetKey, activeWindowId) !== true
  ) {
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
    ...(rawDimensions === undefined ? {} : { rawDimensions }),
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
