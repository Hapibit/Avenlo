/**
 * Pre/post-action visual & UIA verification probes prioritizing `128x128` local ROI
 * grayscale diffing around `(x, y)` with seamless fallback to `64x36` thumbnails.
 */
import { classifyForegroundSample, computeLumaMadScore, WATCH_THUMB_BYTES } from './ambient-sense.ts'
import { pickDefined } from './internal-utils.ts'
import { runWithAbortSignal } from './tools-capture.ts'
import type {
  FastMousePoint,
  FocusedElementProbe,
  ObservationBackend,
  PostActionDiff,
  PostActionVerificationSource,
  RoiDiffResult,
  RoiGrayscaleSample,
  StableWindowHandle,
} from './types.ts'
import { sanitizeUiText } from './ui-tree-utils.ts'
import { compareRoiGrayscale, DEFAULT_ROI_RADIUS } from './win32-fast-roi-diff.ts'

/** Normalized `64x36` luma MAD threshold marking a visible UI change after a control action. */
export const POST_ACTION_MAD_CHANGE_THRESHOLD = 0.015

/** Lower `64x36` full-screen luma MAD threshold for non-ROI keyboard actions (e.g. 2048 tile moves). */
export const KEYBOARD_FULLSCREEN_MAD_THRESHOLD = 0.0025

/** Bounded timeout (`<= 150ms`) for lightweight post-action dirty-rect/luma/ROI hash probes. */
export const DIRTY_RECT_HASH_TIMEOUT_MS = 150

/** Pre-action visual ROI/luma and UIA focus baseline sampled before dispatching a control action. */
export interface ActionVerificationBaseline {
  readonly roi?: RoiGrayscaleSample
  readonly roiPoint?: FastMousePoint
  readonly luma?: Uint8Array
  readonly activeWindow?: string
  readonly focusedElement?: string
}

/** Optional coordinate hints configuring ROI baseline capture around `(x, y)`. */
export interface ActionBaselineOptions {
  readonly roiPoint?: FastMousePoint
  /** Bound only by an authorized Skydive dispatch for this exact window. */
  readonly targetWindowHandle?: StableWindowHandle
  /** Skip synchronous UIA/foreground focus probes on pure-visual Skydive actions to save ~150ms. */
  readonly skipUiaProbe?: boolean
}

/** Optional behavior flags for {@link resolvePostActionDiff}. */
export interface PostActionDiffOptions {
  readonly targetWindowHandle?: StableWindowHandle
  /** Skip post-action UIA/foreground focus probes on pure-visual Skydive actions to save ~150ms. */
  readonly skipUiaProbe?: boolean
  /** Already sampled after the last delivered key, before a no-change batch stop. */
  readonly finalSample?: ActionVerificationBaseline
  /** Optional override for the `64x36` full-screen luma MAD threshold. */
  readonly madThreshold?: number
}

function isValidRoiPoint(point: FastMousePoint | undefined): point is FastMousePoint {
  return point !== undefined && Number.isFinite(point.x) && Number.isFinite(point.y)
}

async function runBoundedProbe<T>(
  outerSignal: AbortSignal | undefined,
  timeoutMs: number,
  task: (probeSignal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  if (outerSignal?.aborted) return undefined
  const timeoutController = new AbortController()
  const onOuterAbort = (): void => {
    timeoutController.abort(outerSignal?.reason)
  }
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true })
  const timer = setTimeout(() => {
    timeoutController.abort(new Error('post-action probe timed out'))
  }, timeoutMs)
  timer.unref()
  try {
    return await runWithAbortSignal(timeoutController.signal, () => task(timeoutController.signal))
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
    outerSignal?.removeEventListener('abort', onOuterAbort)
  }
}

async function probeUiaOrForegroundState(
  backend: ObservationBackend,
  targetLabel: string,
  outerSignal: AbortSignal | undefined,
): Promise<FocusedElementProbe | undefined> {
  if (backend.probeFocusedElement !== undefined) {
    const probed = await runBoundedProbe(
      outerSignal,
      DIRTY_RECT_HASH_TIMEOUT_MS,
      probeSignal => backend.probeFocusedElement?.({ target: targetLabel }, probeSignal) ?? Promise.resolve(null),
    )
    if (probed !== undefined && probed !== null) {
      const activeWindow = probed.activeWindow === undefined ? undefined : sanitizeUiText(probed.activeWindow, 160)
      const focusedElement = probed.focusedElement === undefined ? undefined : sanitizeUiText(probed.focusedElement, 160)
      const isPassword = probed.isPassword === true
      const hasContent = (activeWindow !== undefined && activeWindow.length > 0)
        || (focusedElement !== undefined && focusedElement.length > 0)
        || isPassword
      if (hasContent) {
        return {
          ...(activeWindow !== undefined && activeWindow.length > 0 ? { activeWindow } : {}),
          ...(focusedElement !== undefined && focusedElement.length > 0 ? { focusedElement } : {}),
          ...(isPassword ? { isPassword: true } : {}),
        }
      }
    }
  }
  if (backend.senseForeground !== undefined) {
    const sample = await runBoundedProbe(
      outerSignal,
      DIRTY_RECT_HASH_TIMEOUT_MS,
      probeSignal => backend.senseForeground?.(probeSignal) ?? Promise.resolve(null),
    )
    if (sample !== undefined && sample !== null) {
      const classified = classifyForegroundSample(sample)
      if (!classified.paused) {
        const proc = sanitizeUiText(sample.processName, 80)
        const title = sanitizeUiText(sample.title, 120)
        const label = proc.length > 0 && title.length > 0
          ? `[${proc}] ${title}`
          : (title.length > 0 ? title : proc)
        if (label.length > 0) {
          return { activeWindow: label }
        }
      }
    }
  }
  return undefined
}

async function sampleWatchLuma(
  backend: ObservationBackend,
  targetLabel: string,
  outerSignal: AbortSignal,
  targetWindowHandle: StableWindowHandle | undefined,
  timeoutMs = DIRTY_RECT_HASH_TIMEOUT_MS,
): Promise<Uint8Array | undefined> {
  if (!backend.sampleWatchThumbnail || timeoutMs <= 0) return undefined
  const thumb = await runBoundedProbe(
    outerSignal,
    timeoutMs,
    probeSignal => backend.sampleWatchThumbnail?.({
      target: targetLabel, includeFrame: false, ...pickDefined({ targetWindowHandle }),
    }, probeSignal) ?? Promise.resolve(null),
  )
  if (!thumb || (targetWindowHandle && thumb.target !== targetLabel)) return undefined
  return thumb.luma64x36.byteLength === WATCH_THUMB_BYTES ? thumb.luma64x36 : undefined
}

async function sampleRoiSnapshot(
  backend: ObservationBackend,
  point: FastMousePoint,
  outerSignal: AbortSignal,
): Promise<RoiGrayscaleSample | undefined> {
  const sampled = await runBoundedProbe(
    outerSignal,
    DIRTY_RECT_HASH_TIMEOUT_MS,
    probeSignal => backend.sampleRoiGrayscale?.(point.x, point.y, DEFAULT_ROI_RADIUS, probeSignal) ?? Promise.resolve(null),
  )
  if (!sampled || !sampled.luma.byteLength || sampled.luma.byteLength !== sampled.roiBounds.width * sampled.roiBounds.height) {
    return undefined
  }
  return sampled
}

/** Extract and strip internal hover-subtracted `preClickRoi*` scalar fields emitted by the Win32 worker. */
export function stripAndExtractPreClickRoi(
  receipt: Readonly<Record<string, unknown>>,
): {
  readonly cleanReceipt: Readonly<Record<string, unknown>>
  readonly preClickRoi?: RoiGrayscaleSample
  readonly preClickRoiPoint?: FastMousePoint
} {
  const {
    preClickRoiLumaBase64,
    preClickRoiLeft,
    preClickRoiTop,
    preClickRoiWidth,
    preClickRoiHeight,
    preClickRoiCaptureMs,
    preClickRoiX,
    preClickRoiY,
    ...rest
  } = receipt
  if (
    typeof preClickRoiLumaBase64 !== 'string'
    || preClickRoiLumaBase64.length === 0
    || typeof preClickRoiLeft !== 'number' || !Number.isFinite(preClickRoiLeft)
    || typeof preClickRoiTop !== 'number' || !Number.isFinite(preClickRoiTop)
    || typeof preClickRoiWidth !== 'number' || !Number.isFinite(preClickRoiWidth) || preClickRoiWidth <= 0
    || typeof preClickRoiHeight !== 'number' || !Number.isFinite(preClickRoiHeight) || preClickRoiHeight <= 0
  ) {
    return { cleanReceipt: rest }
  }
  const luma = new Uint8Array(Buffer.from(preClickRoiLumaBase64, 'base64'))
  const width = Math.trunc(preClickRoiWidth)
  const height = Math.trunc(preClickRoiHeight)
  if (luma.byteLength !== width * height) {
    return { cleanReceipt: rest }
  }
  const preClickRoi: RoiGrayscaleSample = {
    roiBounds: { left: Math.trunc(preClickRoiLeft), top: Math.trunc(preClickRoiTop), width, height },
    luma,
    captureMs: typeof preClickRoiCaptureMs === 'number' && Number.isFinite(preClickRoiCaptureMs) ? preClickRoiCaptureMs : 0,
    fallbackUsed: false,
  }
  const preClickRoiPoint: FastMousePoint | undefined =
    typeof preClickRoiX === 'number' && Number.isFinite(preClickRoiX)
    && typeof preClickRoiY === 'number' && Number.isFinite(preClickRoiY)
      ? { x: Math.round(preClickRoiX), y: Math.round(preClickRoiY) }
      : { x: Math.trunc(preClickRoiLeft) + Math.floor(width / 2), y: Math.trunc(preClickRoiTop) + Math.floor(height / 2) }
  return { cleanReceipt: rest, preClickRoi, preClickRoiPoint }
}

/** Merge a post-hover, pre-DOWN `RoiGrayscaleSample` into `baseline`, subtracting mouse hover highlight from post-click diff. */
export function mergePreClickRoiBaseline(
  baseline: ActionVerificationBaseline | undefined,
  preClickRoi: RoiGrayscaleSample | undefined,
  preClickRoiPoint: FastMousePoint | undefined,
): ActionVerificationBaseline | undefined {
  if (preClickRoi === undefined || preClickRoiPoint === undefined) return baseline
  return {
    ...(baseline ?? {}),
    roi: preClickRoi,
    roiPoint: preClickRoiPoint,
  }
}

/** The same number of pixels at a different origin or display scale is not a valid comparison. */
export function sameRoiBounds(before: RoiGrayscaleSample, after: RoiGrayscaleSample): boolean {
  const a = before.roiBounds
  const b = after.roiBounds
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height
    && before.luma.byteLength === after.luma.byteLength
}

/**
 * Sample a local `128x128` ROI (when coordinates & `sampleRoiGrayscale` are available) or fallback
 * `64x36` luma thumbnail alongside UIA focus baseline prior to dispatching an input action.
 * @param backend - Active observation backend.
 * @param targetLabel - Normalized action target label.
 * @param outerSignal - Combined session/turn cancellation signal.
 * @param options - Optional target screen coordinates enabling local ROI capture.
 * @returns Baseline sample (empty object when backend exposes no lightweight probe).
 */
export async function sampleActionBaseline(
  backend: ObservationBackend,
  targetLabel: string,
  outerSignal: AbortSignal,
  options: ActionBaselineOptions = {},
): Promise<ActionVerificationBaseline> {
  const roiPoint = isValidRoiPoint(options.roiPoint) ? options.roiPoint : undefined
  const canThumb = backend.sampleWatchThumbnail !== undefined
  const canUia = options.skipUiaProbe !== true && (backend.probeFocusedElement !== undefined || backend.senseForeground !== undefined)
  if ((roiPoint === undefined || backend.sampleRoiGrayscale === undefined) && !canThumb && !canUia) return {}

  if (roiPoint !== undefined && backend.sampleRoiGrayscale !== undefined) {
    const started = performance.now()
    const [roi, uia] = await Promise.all([
      sampleRoiSnapshot(backend, roiPoint, outerSignal),
      canUia ? probeUiaOrForegroundState(backend, targetLabel, outerSignal) : Promise.resolve(undefined),
    ])
    if (roi !== undefined) {
      return pickDefined({
        roi,
        roiPoint,
        activeWindow: uia?.activeWindow,
        focusedElement: uia?.focusedElement,
      })
    }
    // A failed ROI may fall back to window sampling, but cannot spend a second timeout.
    const remaining = options.skipUiaProbe
      ? Math.floor(DIRTY_RECT_HASH_TIMEOUT_MS - (performance.now() - started))
      : DIRTY_RECT_HASH_TIMEOUT_MS
    const luma = await sampleWatchLuma(backend, targetLabel, outerSignal, options.targetWindowHandle, remaining)
    return pickDefined({ luma, activeWindow: uia?.activeWindow, focusedElement: uia?.focusedElement })
  }

  const [luma, uia] = await Promise.all([
    sampleWatchLuma(backend, targetLabel, outerSignal, options.targetWindowHandle),
    canUia ? probeUiaOrForegroundState(backend, targetLabel, outerSignal) : Promise.resolve(undefined),
  ])
  return pickDefined({ luma, activeWindow: uia?.activeWindow, focusedElement: uia?.focusedElement })
}

/**
 * Compare post-action `128x128` ROI / `64x36` visual luma and UIA focus against `baseline`
 * to measure observable state change without triggering spurious UIA re-scans on tiny toggles.
 * @param backend - Active observation backend.
 * @param targetLabel - Normalized action target label.
 * @param baseline - Pre-action sample captured by {@link sampleActionBaseline}.
 * @param outerSignal - Combined session/turn cancellation signal.
 * @returns Structured {@link PostActionDiff} verification summary.
 */
export async function resolvePostActionDiff(
  backend: ObservationBackend,
  targetLabel: string,
  baseline: ActionVerificationBaseline,
  outerSignal: AbortSignal,
  options: PostActionDiffOptions = {},
): Promise<PostActionDiff> {
  try {
    const baselineRoi = baseline.roi
    const baselinePoint = baseline.roiPoint
    const canRoi = baselineRoi !== undefined && baselinePoint !== undefined && backend.sampleRoiGrayscale !== undefined
    const canThumb = !canRoi && baseline.luma !== undefined && backend.sampleWatchThumbnail !== undefined
    const canUia = options.skipUiaProbe !== true && (backend.probeFocusedElement !== undefined || backend.senseForeground !== undefined)
    if ((!canRoi && !canThumb && !canUia) || outerSignal.aborted) {
      return { changed: false, verificationSource: 'none' }
    }

    const finalSample = options.finalSample
    const sameRoi = baselinePoint && finalSample?.roiPoint?.x === baselinePoint.x && finalSample.roiPoint.y === baselinePoint.y
    const [afterRoi, afterLuma, afterUia] = await Promise.all([
      canRoi ? (sameRoi ? finalSample.roi : undefined) ?? sampleRoiSnapshot(backend, baselinePoint, outerSignal) : undefined,
      canThumb ? finalSample?.luma ?? sampleWatchLuma(backend, targetLabel, outerSignal, options.targetWindowHandle) : undefined,
      canUia ? probeUiaOrForegroundState(backend, targetLabel, outerSignal) : undefined,
    ])

    let visualDiffMad: number | undefined
    let roiDiff: RoiDiffResult | undefined
    let madChanged = false

    if (
      afterRoi !== undefined
      && baselineRoi !== undefined
      && sameRoiBounds(baselineRoi, afterRoi)
    ) {
      roiDiff = compareRoiGrayscale(baselineRoi, afterRoi)
      visualDiffMad = Number(roiDiff.mad.toFixed(4))
      madChanged = roiDiff.changed
    } else if (
      baseline.luma !== undefined
      && afterLuma !== undefined
      && afterLuma.byteLength === baseline.luma.byteLength
      && afterLuma.byteLength > 0
    ) {
      visualDiffMad = Number(computeLumaMadScore(baseline.luma, afterLuma).toFixed(4))
      const madThreshold = typeof options.madThreshold === 'number' && Number.isFinite(options.madThreshold) && options.madThreshold > 0
        ? options.madThreshold
        : POST_ACTION_MAD_CHANGE_THRESHOLD
      madChanged = visualDiffMad >= madThreshold
    }

    const activeWindowAfter = afterUia?.activeWindow
    const focusedElementAfter = afterUia?.focusedElement
    const hasMad = visualDiffMad !== undefined
    const hasUia = activeWindowAfter !== undefined || focusedElementAfter !== undefined

    let verificationSource: PostActionVerificationSource
    if (hasMad && hasUia) verificationSource = 'mad-and-uia'
    else if (hasUia) verificationSource = 'uia'
    else if (hasMad) verificationSource = 'mad'
    else verificationSource = 'none'

    const windowChanged = baseline.activeWindow !== undefined
      && activeWindowAfter !== undefined
      && baseline.activeWindow !== activeWindowAfter
    const focusChanged = baseline.focusedElement !== undefined
      && focusedElementAfter !== undefined
      && baseline.focusedElement !== focusedElementAfter
    const changed = verificationSource === 'none' ? false : (madChanged || windowChanged || focusChanged)

    return {
      changed,
      ...pickDefined({ visualDiffMad, roiDiff, activeWindowAfter, focusedElementAfter }),
      verificationSource,
    }
  } catch {
    return { changed: false, verificationSource: 'none' }
  }
}
