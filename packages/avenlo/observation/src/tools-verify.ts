/**
 * Post-action differential verification, UI Automation element matching,
 * password/R2 guard enforcement, and risk-context builders for `@deepseek-ai/dsh-avenlo-observation`.
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { classifyForegroundSample, computeLumaMadScore } from './ambient-sense.ts'
import { filterTargetWindows, mapImageCoordsToScreen, matchesStableExePath } from './backend.ts'
import { classifyObservationRisk, normalizeObservationTarget, PASSWORD_GUARDED_ACTIONS } from './consent.ts'
import type { AuthorizeRiskContext } from './consent.ts'
import { collapseTargetWhitespace, normalizeProcessKey, parseScreenScope, parseWindowTargetSelector } from './screen-target.ts'
import type { ObservationStateRegistry } from './state.ts'
import {
  buildCachedWindowIdentity,
  runWithAbortSignal,
  type CachedFallbackWindowMeta,
  type CachedUiTreeEntry,
  type ObservationCaptureStore,
} from './tools-capture.ts'
import type { RawActionInput } from './tools-schemas.ts'
import { ObservationError } from './types.ts'
import type {
  BatchFailedStep,
  CaptureGeometry,
  CoordinateSpace,
  FocusedElementProbe,
  ObservationAction,
  ObservationBackend,
  ObservationErrorCode,
  PostActionDiff,
  PostActionVerificationSource,
  UiElementNode,
  UiTreeSnapshot,
} from './types.ts'
import { sanitizeUiText } from './ui-tree-utils.ts'

/** Normalized `64x36` luma MAD threshold marking a visible UI change after a control action. */
export const POST_ACTION_MAD_CHANGE_THRESHOLD = 0.015

/** Bounded timeout (`<= 150ms`) for lightweight post-action dirty-rect/luma hash probes. */
export const DIRTY_RECT_HASH_TIMEOUT_MS = 150

/** Default timeout for native `@trycua/cua-driver` `verify_state` predicate sampling. */
export const DEFAULT_VERIFY_STATE_TIMEOUT_MS = 250

const TERMINAL_CONTROL_ERROR_CODES = new Set<ObservationErrorCode>([
  'ABORTED',
  'CALLER_NOT_LIVE',
  'SUBAGENT_DENIED',
  'CONSENT_UNAVAILABLE',
  'OBSERVE_DENIED',
  'CONTROL_DENIED',
  'ACTION_DRIVER_UNAVAILABLE',
])

const MAX_GUARD_WINDOWS_PER_SESSION = 16
const MAX_R2_ELEMENTS_PER_WINDOW = 64

/** Pre-action visual luma and UIA focus baseline sampled before dispatching a control action. */
export interface ActionVerificationBaseline {
  readonly luma?: Uint8Array
  readonly activeWindow?: string
  readonly focusedElement?: string
}

/** Normalized step payload enriched with resolved element ID, handle tokens, and delivery mode. */
export interface ResolvedRawStep {
  readonly raw: RawActionInput
  readonly resolvedElementId?: string
  readonly elementToken?: string
  readonly snapshotId?: string
  readonly fromZoom?: boolean
  readonly zoomId?: string
  readonly deliveryMode?: 'background' | 'foreground'
  readonly elementNode?: UiElementNode
}

/** Target window metadata resolved from cached UI tree, window list, or persistent guard boxes. */
export interface ResolvedTargetWindowMeta {
  readonly processName?: string
  readonly windowTitle?: string
  readonly windowId?: string
  readonly pid?: number
  readonly exePath?: string
}

function parseActiveWindowDescriptor(label: string): { readonly processName: string; readonly title: string } | undefined {
  const match = /^\[([^\]]+)\]\s*(.*)$/u.exec(label.trim())
  if (match === null) return undefined
  return {
    processName: match[1] ?? '',
    title: match[2] ?? '',
  }
}

/**
 * Determine whether the observed foreground window mismatches the non-screen target selector.
 * @param targetLabel - Normalized action target label.
 * @param activeWindowAfter - Active window descriptor sampled after dispatch.
 * @returns `true` when `activeWindowAfter` clearly belongs to another window.
 */
export function isWindowNotForeground(targetLabel: string, activeWindowAfter: string | undefined): boolean {
  if (activeWindowAfter === undefined || activeWindowAfter.trim().length === 0) return false
  if (parseScreenScope(targetLabel) !== undefined) return false
  const parsed = parseActiveWindowDescriptor(activeWindowAfter)
  if (parsed === undefined) return false
  const selector = parseWindowTargetSelector(targetLabel)
  if (selector.kind === 'pid') return false
  if (selector.kind === 'process') {
    return normalizeProcessKey(parsed.processName) !== normalizeProcessKey(selector.processName)
  }
  if (selector.kind === 'title') {
    return collapseTargetWhitespace(parsed.title).toLowerCase() !== selector.title.toLowerCase()
  }
  return filterTargetWindows([{ id: 0, processName: parsed.processName, title: parsed.title }], targetLabel).length === 0
}

/**
 * Produce a concise actionable diagnostic hint when a control action failed or produced no visible UI change.
 * @param params - Action kind, target, coordinate space, post-action diff, and optional failed batch step.
 * @returns Diagnostic hint string, or `undefined` when action succeeded visibly or verification was unavailable.
 */
export function resolvePostActionDiagnosticHint(params: {
  readonly actionKind: ObservationAction['kind']
  readonly targetLabel: string
  readonly coordinateSpace: CoordinateSpace
  readonly hasCoordinates: boolean
  readonly usedElementId: boolean
  readonly postActionDiff: PostActionDiff
  readonly failedStep?: BatchFailedStep
}): string | undefined {
  if (
    params.actionKind === 'wait'
    || params.postActionDiff.changed
    || (params.postActionDiff.verificationSource === 'none' && params.failedStep === undefined)
  ) {
    return undefined
  }
  if (isWindowNotForeground(params.targetLabel, params.postActionDiff.activeWindowAfter)) {
    return `未检测到视觉或焦点变化：当前前台窗口（${params.postActionDiff.activeWindowAfter ?? ''}）与目标窗口「${params.targetLabel}」不一致（目标窗口可能未前置或被遮挡）；请先点击激活目标窗口，或先采集 avenlo_observe_screen(include_ui_tree=true) 后改用 element_id / invoke_element / set_value。`
  }
  if (params.actionKind === 'batch') {
    if (params.failedStep !== undefined) {
      return `批量步骤在第 ${String(params.failedStep.stepIndex + 1)} 步（${params.failedStep.action}）失败且未检测到视觉/焦点变化：请先调用 avenlo_observe_screen(include_ui_tree=true) 核对界面状态后调整步骤。`
    }
    return '批量步骤已执行但未检测到视觉或焦点变化：请确认目标窗口是否前置、坐标是否误将截图像素当作屏幕坐标（需设 coordinate_space="image"），或改用 element_id / invoke_element / set_value。'
  }
  if (params.hasCoordinates && params.coordinateSpace === 'screen' && !params.usedElementId) {
    return '未检测到视觉或焦点变化：当前坐标按物理屏幕 coordinate_space="screen" 派发；若坐标来自截图，请确认是否漏设 coordinate_space="image"，或先调用 avenlo_observe_screen(include_ui_tree=true) 改用 element_id / invoke_element / set_value。'
  }
  if (params.hasCoordinates) {
    const modeLabel = params.usedElementId ? 'element_id 物理中心坐标' : 'image 缩放映射坐标'
    return `未检测到视觉或焦点变化（已按 ${modeLabel} 派发）：目标控件可能未前置聚焦、处于禁用态或无视觉反馈；建议刷新 avenlo_observe_screen(include_ui_tree=true) 并改用 invoke_element / set_value 语义直调。`
  }
  if (params.actionKind === 'type_text' || params.actionKind === 'press_key' || params.actionKind === 'hotkey') {
    return '未检测到视觉或焦点变化：按键或文本可能未落入可编辑焦点控件（受窗口未前置或 IME 漂移影响）；建议先点击目标输入框或改用 set_value 配合 element_id / automation_id 直接写入。'
  }
  return '未检测到视觉或焦点变化：UIA 语义操作已派发但界面未产生显著变化（控件可能已处于目标状态或窗口未重绘）；可调用 avenlo_observe_screen(include_ui_tree=true) 核对最新控件状态。'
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
      if ((activeWindow !== undefined && activeWindow.length > 0) || (focusedElement !== undefined && focusedElement.length > 0)) {
        return {
          ...(activeWindow !== undefined && activeWindow.length > 0 ? { activeWindow } : {}),
          ...(focusedElement !== undefined && focusedElement.length > 0 ? { focusedElement } : {}),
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

/**
 * Sample a bounded `64x36` luma thumbnail and UIA focus baseline prior to dispatching an input action.
 * @param backend - Active observation backend.
 * @param targetLabel - Normalized action target label.
 * @param outerSignal - Combined session/turn cancellation signal.
 * @returns Baseline sample (empty object when backend exposes no lightweight probe).
 */
export async function sampleActionBaseline(
  backend: ObservationBackend,
  targetLabel: string,
  outerSignal: AbortSignal,
): Promise<ActionVerificationBaseline> {
  const canThumb = backend.sampleWatchThumbnail !== undefined
  const canUia = backend.probeFocusedElement !== undefined || backend.senseForeground !== undefined
  if (!canThumb && !canUia) return {}
  const [thumb, uia] = await Promise.all([
    canThumb
      ? runBoundedProbe(
        outerSignal,
        DIRTY_RECT_HASH_TIMEOUT_MS,
        probeSignal => backend.sampleWatchThumbnail?.({ target: targetLabel, includeFrame: false }, probeSignal) ?? Promise.resolve(null),
      )
      : Promise.resolve(undefined),
    canUia ? probeUiaOrForegroundState(backend, targetLabel, outerSignal) : Promise.resolve(undefined),
  ])
  const luma = thumb !== undefined && thumb !== null && thumb.luma64x36.byteLength > 0 ? thumb.luma64x36 : undefined
  return {
    ...(luma === undefined ? {} : { luma }),
    ...(uia?.activeWindow === undefined ? {} : { activeWindow: uia.activeWindow }),
    ...(uia?.focusedElement === undefined ? {} : { focusedElement: uia.focusedElement }),
  }
}

/**
 * Compare post-action visual luma and UIA focus against `baseline` to measure observable state change.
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
): Promise<PostActionDiff> {
  try {
    const canThumb = baseline.luma !== undefined && backend.sampleWatchThumbnail !== undefined
    const canUia = backend.probeFocusedElement !== undefined || backend.senseForeground !== undefined
    if ((!canThumb && !canUia) || outerSignal.aborted) {
      return { changed: false, verificationSource: 'none' }
    }
    const [afterThumb, afterUia] = await Promise.all([
      canThumb
        ? runBoundedProbe(
          outerSignal,
          DIRTY_RECT_HASH_TIMEOUT_MS,
          probeSignal => backend.sampleWatchThumbnail?.({ target: targetLabel, includeFrame: false }, probeSignal) ?? Promise.resolve(null),
        )
        : Promise.resolve(undefined),
      canUia ? probeUiaOrForegroundState(backend, targetLabel, outerSignal) : Promise.resolve(undefined),
    ])

    let visualDiffMad: number | undefined
    if (
      baseline.luma !== undefined
      && afterThumb !== undefined
      && afterThumb !== null
      && afterThumb.luma64x36.byteLength === baseline.luma.byteLength
      && afterThumb.luma64x36.byteLength > 0
    ) {
      visualDiffMad = Number(computeLumaMadScore(baseline.luma, afterThumb.luma64x36).toFixed(4))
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

    const madChanged = visualDiffMad !== undefined && visualDiffMad >= POST_ACTION_MAD_CHANGE_THRESHOLD
    const windowChanged = baseline.activeWindow !== undefined
      && activeWindowAfter !== undefined
      && baseline.activeWindow !== activeWindowAfter
    const focusChanged = baseline.focusedElement !== undefined
      && focusedElementAfter !== undefined
      && baseline.focusedElement !== focusedElementAfter
    const changed = verificationSource === 'none' ? false : (madChanged || windowChanged || focusChanged)

    return {
      changed,
      ...(visualDiffMad === undefined ? {} : { visualDiffMad }),
      ...(activeWindowAfter === undefined ? {} : { activeWindowAfter }),
      ...(focusedElementAfter === undefined ? {} : { focusedElementAfter }),
      verificationSource,
    }
  } catch {
    return { changed: false, verificationSource: 'none' }
  }
}

/**
 * Determine whether `err` represents a transient stale UIA snapshot/element error eligible for local re-resolution.
 * @param err - Caught execution error.
 * @returns `true` when safe to re-inspect and re-match the UI element once.
 */
export function isRecoverableStaleElementError(err: unknown): boolean {
  if (!(err instanceof ObservationError)) return false
  if (TERMINAL_CONTROL_ERROR_CODES.has(err.code) || err.code === 'INVALID_TARGET') return false
  return /stale|snapshot|element[_\s]?token|element[_\s]?not[_\s]?found|未能定位|已失效|已过期/iu.test(err.message)
}

/**
 * Determine whether `err` indicates window focus/occlusion mismatch eligible for bounded `bring_to_front` recovery.
 * @param err - Caught execution error.
 * @returns `true` when `bring_to_front` may recover foreground input delivery.
 */
export function isRecoverableFocusError(err: unknown): boolean {
  if (!(err instanceof ObservationError)) return false
  if (TERMINAL_CONTROL_ERROR_CODES.has(err.code) || err.code === 'INVALID_TARGET') return false
  return /foreground|focus|not\s*active|occluded|unfocused|前台|聚焦|焦点/iu.test(err.message)
}

/**
 * Match a refreshed UI Automation node by `automationId`, `role` + `name`, `name`, or compact `elementId`.
 * @param elements - Freshly inspected UI elements.
 * @param criteria - Target selector criteria from the stale step.
 * @returns Matching enabled {@link UiElementNode} or `undefined`.
 */
export function matchFreshUiElementNode(
  elements: readonly UiElementNode[],
  criteria: {
    readonly elementId?: string
    readonly automationId?: string
    readonly name?: string
    readonly role?: string
  },
): UiElementNode | undefined {
  const autoId = criteria.automationId?.trim()
  if (autoId !== undefined && autoId.length > 0) {
    const byAutoId = elements.find(el => el.enabled !== false && el.automationId === autoId)
    if (byAutoId !== undefined) return byAutoId
  }
  const nameLower = criteria.name?.trim().toLowerCase()
  const roleLower = criteria.role?.trim().toLowerCase()
  if (nameLower !== undefined && nameLower.length > 0 && roleLower !== undefined && roleLower.length > 0) {
    const byRoleName = elements.find(
      el => el.enabled !== false && el.role.toLowerCase() === roleLower && el.name.toLowerCase() === nameLower,
    )
    if (byRoleName !== undefined) return byRoleName
  }
  if (nameLower !== undefined && nameLower.length > 0) {
    const byName = elements.find(el => el.enabled !== false && el.name.toLowerCase() === nameLower)
    if (byName !== undefined) return byName
  }
  const elId = criteria.elementId?.trim()
  if (elId !== undefined && elId.length > 0) {
    const byId = elements.find(el => el.enabled !== false && el.id === elId)
    if (byId !== undefined && (roleLower === undefined || roleLower.length === 0 || byId.role.toLowerCase() === roleLower)) {
      return byId
    }
  }
  return undefined
}

/**
 * Test whether screen point `(x, y)` lies inside `bounds` (inclusive).
 * @param x - Physical screen X coordinate.
 * @param y - Physical screen Y coordinate.
 * @param bounds - Element bounding rectangle.
 * @returns `true` when `(x, y)` falls inside `bounds`.
 */
function isPointInsideBounds(
  x: number,
  y: number,
  bounds: UiElementNode['bounds'],
): boolean {
  return x >= bounds.x && x <= bounds.x + bounds.w && y >= bounds.y && y <= bounds.y + bounds.h
}

/**
 * Check whether `el` carries an `R2` high-risk semantic label or `automationId` worth preserving across refreshes.
 * @param el - Candidate UI element node.
 * @returns `true` when `el` classifies as tier `R2`.
 */
function isR2SemanticElement(el: UiElementNode): boolean {
  if (el.bounds.w <= 0 || el.bounds.h <= 0) return false
  const name = el.name.trim()
  const autoId = el.automationId?.trim() ?? ''
  if (name.length === 0 && autoId.length === 0) return false
  return classifyObservationRisk({
    tier: 'control',
    ...(name.length > 0 ? { elementName: name } : {}),
    ...(autoId.length > 0 ? { automationId: autoId } : {}),
  }).rule.tier === 'R2'
}

/**
 * Build a stable deduplication key for persisted `R2` semantic guard entries.
 * @param el - R2 semantic UI element node.
 * @returns Composite deduplication key covering role, name, automationId, and bounds.
 */
function r2ElementDedupKey(el: UiElementNode): string {
  return `${el.role}\0${el.name}\0${el.automationId ?? ''}\0${String(el.bounds.x)},${String(el.bounds.y)},${String(el.bounds.w)},${String(el.bounds.h)}`
}

/**
 * Determine whether a cached UI tree or guard entry matches a target key/label across process, PID, title, and monitor selectors.
 * @param cached - Cached UI tree or persistent guard entry.
 * @param targetKey - Normalized target key.
 * @param targetLabel - Optional target label.
 * @returns `true` when `cached` belongs to the requested target.
 */
function doesCachedEntryMatchTarget(
  cached: CachedUiTreeEntry,
  targetKey: string,
  targetLabel?: string,
): boolean {
  if (cached.targetKey === targetKey) return true
  const rawCandidate = targetLabel?.trim() || (
    targetKey.startsWith('window:') ? targetKey.slice('window:'.length) : targetKey
  )
  const collapsed = collapseTargetWhitespace(rawCandidate)
  if (collapsed.length === 0) return false
  if (parseScreenScope(collapsed) !== undefined) return false

  const handle = cached.windowHandle
  const identity = cached.windowIdentity
  if (handle !== undefined) {
    const syntheticWindow = {
      id: handle.pid,
      title: handle.lastTitle,
      processName: handle.processName,
      exePath: handle.exePath,
      windowId: handle.windowId,
      ...(handle.displayId === undefined ? {} : { displayId: handle.displayId }),
      isForeground: handle.isForeground,
    }
    if (filterTargetWindows([syntheticWindow], collapsed).length > 0) {
      return true
    }
  }

  const selector = parseWindowTargetSelector(collapsed)
  const cachedRawProc = handle?.processName
    || identity?.processName
    || cached.targetLabel.replace(/^process:/iu, '')
  const cachedProcKey = cachedRawProc.length > 0 ? normalizeProcessKey(cachedRawProc) : ''
  const cachedPid = handle?.pid ?? identity?.pid
  const cachedTitle = (handle?.lastTitle ?? identity?.title ?? '').toLowerCase()

  switch (selector.kind) {
    case 'pid':
      return cachedPid !== undefined && cachedPid > 0 && cachedPid === selector.pid
    case 'process': {
      const needleKey = normalizeProcessKey(selector.processName)
      if (
        cachedProcKey.length > 0
        && (cachedProcKey === needleKey || cachedProcKey.includes(needleKey) || needleKey.includes(cachedProcKey))
      ) {
        return true
      }
      return handle !== undefined && matchesStableExePath(handle.exePath, selector.processName)
    }
    case 'title':
      return cachedTitle.length > 0 && cachedTitle.includes(selector.title.toLowerCase())
    case 'monitor':
      return cached.targetKey === selector.key
        || handle?.displayId === String(selector.monitorNumber)
        || handle?.displayId === `screen:${String(selector.monitorNumber)}`
    case 'fallback': {
      const needleKey = normalizeProcessKey(selector.query)
      if (cachedProcKey.length > 0 && (cachedProcKey === needleKey || cachedProcKey.includes(needleKey))) {
        return true
      }
      if (handle !== undefined && matchesStableExePath(handle.exePath, selector.query)) {
        return true
      }
      if (cachedTitle.length > 0 && cachedTitle.includes(selector.query.toLowerCase())) {
        return true
      }
      return cached.targetLabel.toLowerCase() === collapsed.toLowerCase()
    }
  }
}

/**
 * Resolve all candidate physical screen coordinates corresponding to a raw action's `(x, y)` for guard hit-testing.
 * @param captureStore - Session capture cache store.
 * @param sessionId - Root session identity.
 * @param raw - Raw action parameters.
 * @param cached - Cached UI tree or guard entry providing fallback screenshot geometry.
 * @param targetKey - Normalized target key.
 * @returns Candidate physical screen coordinates to test against guarded element bounding boxes.
 */
function resolvePasswordGuardScreenPoints(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  raw: RawActionInput,
  cached: CachedUiTreeEntry,
  targetKey: string,
): readonly { readonly x: number; readonly y: number }[] {
  if (typeof raw.x !== 'number' || !Number.isFinite(raw.x) || typeof raw.y !== 'number' || !Number.isFinite(raw.y)) {
    return []
  }
  const points: Array<{ readonly x: number; readonly y: number }> = []
  const rawSpace = (raw.coordinate_space ?? raw.coordinateSpace)?.trim().toLowerCase()
  const fromZoom = raw.from_zoom === true || raw.fromZoom === true
  const zoomId = (raw.zoom_id ?? raw.zoomId)?.trim()
  const hasZoom = fromZoom || (zoomId !== undefined && zoomId.length > 0)

  const zoomGeometries: CaptureGeometry[] = []
  if (zoomId !== undefined && zoomId.length > 0) {
    const byId = captureStore.getZoomGeometryById(sessionId, zoomId)
    if (byId !== undefined) zoomGeometries.push(byId)
  }
  const zoomForCached = captureStore.getZoomGeometry(sessionId, cached.targetKey)
  if (zoomForCached !== undefined) zoomGeometries.push(zoomForCached)
  if (targetKey !== cached.targetKey) {
    const zoomForTarget = captureStore.getZoomGeometry(sessionId, targetKey)
    if (zoomForTarget !== undefined) zoomGeometries.push(zoomForTarget)
  }

  const screenshotGeometries: CaptureGeometry[] = []
  const geomForCached = captureStore.getGeometry(sessionId, cached.targetKey)
  if (geomForCached !== undefined) screenshotGeometries.push(geomForCached)
  if (targetKey !== cached.targetKey) {
    const geomForTarget = captureStore.getGeometry(sessionId, targetKey)
    if (geomForTarget !== undefined) screenshotGeometries.push(geomForTarget)
  }
  if (cached.lastScreenshotGeometry !== undefined) {
    screenshotGeometries.push(cached.lastScreenshotGeometry)
  }

  if (hasZoom) {
    const candidates = zoomGeometries.length > 0 ? zoomGeometries : screenshotGeometries
    for (const geometry of candidates) {
      points.push(mapImageCoordsToScreen(raw.x, raw.y, geometry))
    }
    if (rawSpace !== 'image' && zoomGeometries.length === 0) {
      points.push({ x: raw.x, y: raw.y }, { x: Math.round(raw.x), y: Math.round(raw.y) })
    }
  } else if (rawSpace === 'image') {
    for (const geometry of screenshotGeometries) {
      points.push(mapImageCoordsToScreen(raw.x, raw.y, geometry))
    }
  } else {
    points.push({ x: raw.x, y: raw.y }, { x: Math.round(raw.x), y: Math.round(raw.y) })
  }

  return points
}

function extractWindowMetaFromCachedEntry(entry: CachedUiTreeEntry): ResolvedTargetWindowMeta {
  const processName = entry.windowHandle?.processName || entry.windowIdentity?.processName
  const windowTitle = entry.windowHandle?.lastTitle || entry.windowIdentity?.title
  const pid = entry.windowHandle?.pid ?? entry.windowIdentity?.pid
  return {
    ...(processName !== undefined && processName.length > 0 ? { processName } : {}),
    ...(windowTitle !== undefined && windowTitle.length > 0 ? { windowTitle } : {}),
    ...(entry.windowHandle?.windowId !== undefined ? { windowId: entry.windowHandle.windowId } : {}),
    ...(pid !== undefined && pid > 0 ? { pid } : {}),
    ...(entry.windowHandle?.exePath !== undefined && entry.windowHandle.exePath.length > 0
      ? { exePath: entry.windowHandle.exePath }
      : {}),
  }
}

/**
 * Persistent session guard store retaining password-field bounds and `R2` semantic elements
 * across `ui_query` misses, window switches, and control revocation.
 */
export class ObservationGuardStore {
  private readonly passwordGuardsBySession = new Map<SessionId, readonly CachedUiTreeEntry[]>()
  private readonly r2SemanticGuardsBySession = new Map<SessionId, readonly CachedUiTreeEntry[]>()

  /**
   * Clear persistent password-field guard boxes for one root session.
   * @param sessionId - Root session identity.
   */
  clearSessionPasswordGuards(sessionId: SessionId): void {
    this.passwordGuardsBySession.delete(sessionId)
  }

  /** Clear persistent password-field guard boxes across all sessions. */
  clearAllPasswordGuards(): void {
    this.passwordGuardsBySession.clear()
  }

  /**
   * Clear persistent `R2` semantic guard boxes for one root session.
   * @param sessionId - Root session identity.
   */
  clearSessionR2SemanticGuards(sessionId: SessionId): void {
    this.r2SemanticGuardsBySession.delete(sessionId)
  }

  /** Clear persistent `R2` semantic guard boxes across all sessions. */
  clearAllR2SemanticGuards(): void {
    this.r2SemanticGuardsBySession.clear()
  }

  /**
   * Collect all known password-protected {@link UiElementNode} boxes for `sessionId`.
   * @param captureStore - Session capture cache store.
   * @param sessionId - Root session identity.
   * @returns Deduplicated list of password-marked UI elements.
   */
  getSessionPasswordNodes(captureStore: ObservationCaptureStore, sessionId: SessionId): readonly UiElementNode[] {
    const out: UiElementNode[] = []
    const current = captureStore.getUiTree(sessionId)
    if (current !== undefined) {
      for (const el of current.elementsById.values()) {
        if (el.isPassword === true) out.push(el)
      }
    }
    const persisted = this.passwordGuardsBySession.get(sessionId) ?? []
    for (const entry of persisted) {
      for (const el of entry.elementsById.values()) {
        if (el.isPassword === true) out.push(el)
      }
    }
    return out
  }

  /**
   * Persist any `isPassword === true` nodes from `entry` so password guards survive `uiTree` eviction.
   * @param sessionId - Root session identity.
   * @param entry - Newly captured {@link CachedUiTreeEntry}.
   */
  recordSessionPasswordGuards(sessionId: SessionId, entry: CachedUiTreeEntry): void {
    const passwordElements = new Map<string, UiElementNode>()
    for (const [id, el] of entry.elementsById.entries()) {
      if (el.isPassword === true) {
        passwordElements.set(id, el)
      }
    }
    if (passwordElements.size === 0) return
    const guardEntry: CachedUiTreeEntry = {
      ...entry,
      elementsById: passwordElements,
    }
    const existing = this.passwordGuardsBySession.get(sessionId) ?? []
    const next = existing.filter((item) => {
      if (guardEntry.windowHandle !== undefined && item.windowHandle !== undefined) {
        return item.windowHandle.windowId !== guardEntry.windowHandle.windowId
      }
      return item.targetKey !== guardEntry.targetKey
    })
    next.push(guardEntry)
    if (next.length > MAX_GUARD_WINDOWS_PER_SESSION) {
      next.splice(0, next.length - MAX_GUARD_WINDOWS_PER_SESSION)
    }
    this.passwordGuardsBySession.set(sessionId, next)
  }

  /**
   * Persist `R2` high-risk UIA and OCR nodes per window so coordinate clicks cannot bypass `R2` confirmation.
   * @param options - Session identity, target metadata, candidate elements, and optional merge flag.
   */
  recordSessionR2SemanticGuards(options: {
    readonly sessionId: SessionId
    readonly targetKey: string
    readonly targetLabel: string
    readonly elements: readonly UiElementNode[]
    readonly fallbackWindow?: CachedFallbackWindowMeta
    readonly uiTreeMeta?: Pick<UiTreeSnapshot, 'pid' | 'processName' | 'windowTitle' | 'windowId' | 'snapshotId'>
    readonly lastScreenshotGeometry?: CaptureGeometry
    readonly mergeExisting?: boolean
  }): void {
    const {
      sessionId,
      targetKey,
      targetLabel,
      elements,
      fallbackWindow,
      uiTreeMeta,
      lastScreenshotGeometry,
      mergeExisting = false,
    } = options
    const r2Candidates = elements.filter(isR2SemanticElement)
    if (r2Candidates.length === 0) return

    const { windowHandle, windowIdentity } = buildCachedWindowIdentity(uiTreeMeta, fallbackWindow)

    const matchesSameWindow = (item: CachedUiTreeEntry): boolean => {
      if (windowHandle !== undefined && item.windowHandle !== undefined) {
        return item.windowHandle.windowId === windowHandle.windowId
      }
      if (
        windowIdentity !== undefined
        && item.windowIdentity !== undefined
        && windowIdentity.pid > 0
        && item.windowIdentity.pid > 0
      ) {
        return item.windowIdentity.pid === windowIdentity.pid
          && normalizeProcessKey(item.windowIdentity.processName) === normalizeProcessKey(windowIdentity.processName)
      }
      return item.targetKey === targetKey
    }

    const existing = this.r2SemanticGuardsBySession.get(sessionId) ?? []
    const previousMatch = mergeExisting ? existing.find(matchesSameWindow) : undefined

    const mergedElements = new Map<string, UiElementNode>()
    const seenDedupKeys = new Set<string>()
    let seq = 0
    const addNode = (el: UiElementNode): void => {
      if (mergedElements.size >= MAX_R2_ELEMENTS_PER_WINDOW) return
      const dk = r2ElementDedupKey(el)
      if (seenDedupKeys.has(dk)) return
      seenDedupKeys.add(dk)
      seq += 1
      mergedElements.set(`r2_${String(seq)}`, el)
    }

    for (const el of r2Candidates) {
      addNode(el)
    }
    if (previousMatch !== undefined) {
      for (const prevEl of previousMatch.elementsById.values()) {
        addNode(prevEl)
      }
    }

    const guardEntry: CachedUiTreeEntry = {
      targetKey,
      targetLabel,
      ...(windowHandle === undefined ? {} : { windowHandle }),
      ...(uiTreeMeta?.snapshotId === undefined ? {} : { snapshotId: uiTreeMeta.snapshotId }),
      ...(windowIdentity === undefined ? {} : { windowIdentity }),
      elementsById: mergedElements,
      ...(lastScreenshotGeometry === undefined ? {} : { lastScreenshotGeometry }),
    }

    const next = existing.filter(item => !matchesSameWindow(item))
    next.push(guardEntry)
    if (next.length > MAX_GUARD_WINDOWS_PER_SESSION) {
      next.splice(0, next.length - MAX_GUARD_WINDOWS_PER_SESSION)
    }
    this.r2SemanticGuardsBySession.set(sessionId, next)
  }

  /**
   * Enforce cached password-field protection against pointer coordinates, element tokens, and UIA selectors.
   * @param options - Capture store, session identity, raw step input, target key, and optional resolved element node.
   */
  assertCachedPasswordGuard(options: {
    readonly captureStore: ObservationCaptureStore
    readonly sessionId: SessionId
    readonly raw: RawActionInput
    readonly targetKey: string
    readonly resolvedElementNode?: UiElementNode
    readonly targetLabel?: string
  }): void {
    const { captureStore, sessionId, raw, targetKey, resolvedElementNode, targetLabel } = options
    const actionKind = raw.action.trim()
    if (!PASSWORD_GUARDED_ACTIONS.has(actionKind)) return

    if (resolvedElementNode?.isPassword === true) {
      throw new ObservationError(
        'CONTROL_DENIED',
        `observation: 目标控件为密码输入框（isPassword=true），禁止执行 ${actionKind} 操作`,
      )
    }

    const candidates: CachedUiTreeEntry[] = []
    const currentTree = captureStore.getUiTree(sessionId)
    if (currentTree !== undefined) candidates.push(currentTree)
    const persistedGuards = this.passwordGuardsBySession.get(sessionId)
    if (persistedGuards !== undefined) candidates.push(...persistedGuards)
    if (candidates.length === 0) return

    const rawToken = (raw.element_token ?? raw.elementToken)?.trim()
    if (rawToken !== undefined && rawToken.length > 0) {
      for (const cached of candidates) {
        for (const node of cached.elementsById.values()) {
          if (node.isPassword !== true) continue
          if (node.elementToken !== undefined && node.elementToken === rawToken) {
            throw new ObservationError(
              'CONTROL_DENIED',
              `observation: 目标控件为密码输入框（isPassword=true），禁止通过 element_token 执行 ${actionKind} 操作`,
            )
          }
        }
      }
    }

    const isScreenTarget = targetKey === 'screen' || parseScreenScope(targetLabel ?? targetKey) !== undefined
    const autoId = (raw.automationId ?? raw.automation_id)?.trim()
    const name = raw.name?.trim()
    const ctrlType = (raw.controlType ?? raw.control_type)?.trim().toLowerCase()
    const hasSelector = (autoId !== undefined && autoId.length > 0) || (name !== undefined && name.length > 0)

    for (const cached of candidates) {
      const targetMatches = doesCachedEntryMatchTarget(cached, targetKey, targetLabel)
      const coordTargetMatches = targetMatches || isScreenTarget
      if (coordTargetMatches) {
        const candidatePoints = resolvePasswordGuardScreenPoints(captureStore, sessionId, raw, cached, targetKey)
        if (candidatePoints.length > 0) {
          for (const node of cached.elementsById.values()) {
            if (node.isPassword !== true) continue
            if (candidatePoints.some(pt => isPointInsideBounds(pt.x, pt.y, node.bounds))) {
              throw new ObservationError(
                'CONTROL_DENIED',
                `observation: 目标坐标落入密码输入框（isPassword=true）区域，禁止执行 ${actionKind} 操作`,
              )
            }
          }
        }
      }

      if (!targetMatches || (actionKind !== 'set_value' && actionKind !== 'invoke_element') || !hasSelector) {
        continue
      }
      for (const node of cached.elementsById.values()) {
        if (node.isPassword !== true) continue
        const idOk = autoId === undefined || autoId.length === 0 || node.automationId === autoId
        const nameOk = name === undefined || name.length === 0 || node.name.toLowerCase() === name.toLowerCase()
        const typeOk = ctrlType === undefined || ctrlType.length === 0 || node.role.toLowerCase() === ctrlType
        if (idOk && nameOk && typeOk) {
          throw new ObservationError(
            'CONTROL_DENIED',
            `observation: 目标控件为密码输入框（isPassword=true），禁止通过 ${actionKind} 操作`,
          )
        }
      }
    }
  }

  /**
   * Resolve window identity metadata (`processName`, `windowTitle`, `windowId`, `pid`, `exePath`) for `targetLabel`.
   * @param options - Capture store, state registry, session ID, target label, and optional cached UI tree.
   * @returns Matched window identity metadata, or `{}` when unknown.
   */
  resolveWindowMetaForTarget(options: {
    readonly captureStore: ObservationCaptureStore
    readonly states: ObservationStateRegistry
    readonly sessionId: SessionId
    readonly targetLabel: string
    readonly cached: CachedUiTreeEntry | undefined
  }): ResolvedTargetWindowMeta {
    const { captureStore, states, sessionId, targetLabel, cached } = options
    const targetKey = normalizeObservationTarget(targetLabel).key
    const isScreenTarget = targetKey === 'screen' || parseScreenScope(targetLabel) !== undefined

    if (cached !== undefined && !isScreenTarget && doesCachedEntryMatchTarget(cached, targetKey, targetLabel)) {
      return extractWindowMetaFromCachedEntry(cached)
    }

    const lastWindows = captureStore.getLastWindows(sessionId)
    const stateActiveWindow = states.current(sessionId)?.activeWindow
    let matchedWindow = isScreenTarget
      ? (lastWindows.find(w => w.isForeground === true) ?? stateActiveWindow ?? lastWindows[0])
      : undefined
    if (!isScreenTarget) {
      try {
        const candidates = filterTargetWindows(lastWindows, targetLabel)
        matchedWindow = candidates.find(w => w.isForeground === true) ?? candidates[0]
      } catch {
        matchedWindow = undefined
      }
      if (matchedWindow === undefined && stateActiveWindow !== undefined) {
        try {
          if (filterTargetWindows([stateActiveWindow], targetLabel).length > 0) {
            matchedWindow = stateActiveWindow
          }
        } catch {
          matchedWindow = undefined
        }
      }
    }
    if (matchedWindow !== undefined) {
      return {
        ...(matchedWindow.processName.length > 0 ? { processName: matchedWindow.processName } : {}),
        ...(matchedWindow.title.length > 0 ? { windowTitle: matchedWindow.title } : {}),
        ...(matchedWindow.windowId !== undefined && matchedWindow.windowId.length > 0
          ? { windowId: matchedWindow.windowId }
          : {}),
        ...(matchedWindow.id > 0 ? { pid: matchedWindow.id } : {}),
        ...(matchedWindow.exePath !== undefined && matchedWindow.exePath.length > 0
          ? { exePath: matchedWindow.exePath }
          : {}),
      }
    }

    if (isScreenTarget && cached !== undefined) {
      return extractWindowMetaFromCachedEntry(cached)
    }

    const guardEntries = [
      ...(this.r2SemanticGuardsBySession.get(sessionId) ?? []),
      ...(this.passwordGuardsBySession.get(sessionId) ?? []),
    ]
    const matchedGuard = guardEntries.find(entry => doesCachedEntryMatchTarget(entry, targetKey, targetLabel))
    return matchedGuard === undefined ? {} : extractWindowMetaFromCachedEntry(matchedGuard)
  }

  /**
   * Find the tightest matching UI element or persisted `R2` guard node hit by `stepItem` coordinates.
   * @param options - Capture store, session ID, cached UI tree, target label, and resolved step metadata.
   * @returns Smallest hit {@link UiElementNode} (prioritizing `R2` semantic hits) or `undefined`.
   */
  findHitElementForStep(options: {
    readonly captureStore: ObservationCaptureStore
    readonly sessionId: SessionId
    readonly cached: CachedUiTreeEntry | undefined
    readonly targetLabel: string
    readonly stepItem: ResolvedRawStep | undefined
  }): UiElementNode | undefined {
    const { captureStore, sessionId, cached, targetLabel, stepItem } = options
    if (stepItem?.elementNode !== undefined) return stepItem.elementNode
    if (stepItem === undefined) return undefined
    const targetKey = normalizeObservationTarget(targetLabel).key
    const isScreenTarget = targetKey === 'screen' || parseScreenScope(targetLabel) !== undefined

    const candidateEntries: CachedUiTreeEntry[] = []
    if (cached !== undefined && (isScreenTarget || doesCachedEntryMatchTarget(cached, targetKey, targetLabel))) {
      candidateEntries.push(cached)
    }
    for (const guardEntry of this.r2SemanticGuardsBySession.get(sessionId) ?? []) {
      if (isScreenTarget || doesCachedEntryMatchTarget(guardEntry, targetKey, targetLabel)) {
        candidateEntries.push(guardEntry)
      }
    }
    if (candidateEntries.length === 0) return undefined

    const r2Hits: UiElementNode[] = []
    const normalHits: UiElementNode[] = []
    for (const entry of candidateEntries) {
      const candidatePoints = resolvePasswordGuardScreenPoints(captureStore, sessionId, stepItem.raw, entry, targetKey)
      if (candidatePoints.length === 0) continue
      for (const node of entry.elementsById.values()) {
        if (node.bounds.w <= 0 || node.bounds.h <= 0) continue
        if (candidatePoints.some(pt => isPointInsideBounds(pt.x, pt.y, node.bounds))) {
          if (isR2SemanticElement(node)) {
            r2Hits.push(node)
          } else {
            normalHits.push(node)
          }
        }
      }
    }
    if (r2Hits.length > 0) {
      r2Hits.sort((a, b) => (a.bounds.w * a.bounds.h) - (b.bounds.w * b.bounds.h))
      return r2Hits[0]
    }
    if (normalHits.length === 0) return undefined
    normalHits.sort((a, b) => (a.bounds.w * a.bounds.h) - (b.bounds.w * b.bounds.h))
    return normalHits[0]
  }

  /**
   * Build the {@link AuthorizeRiskContext} evaluated by `consent.authorize` before dispatching control actions.
   * @param options - Capture store, state registry, session ID, raw action, resolved steps, and fallback target.
   * @returns Aggregated risk context including window handle, OCR/UIA context, and optional R2 preview screenshot.
   */
  buildControlRiskContext(options: {
    readonly captureStore: ObservationCaptureStore
    readonly states: ObservationStateRegistry
    readonly sessionId: SessionId
    readonly raw: RawActionInput
    readonly stepMeta: readonly ResolvedRawStep[]
    readonly fallbackTargetLabel?: string
  }): AuthorizeRiskContext {
    const { captureStore, states, sessionId, raw, stepMeta, fallbackTargetLabel = 'screen' } = options
    const cached = captureStore.getUiTree(sessionId)
    const evaluatedSteps = stepMeta.map((stepItem) => {
      const stepTarget = stepItem.raw.target?.trim() || raw.target?.trim() || fallbackTargetLabel
      const stepTargetKey = normalizeObservationTarget(stepTarget).key
      const isStepScreenTarget = stepTargetKey === 'screen' || parseScreenScope(stepTarget) !== undefined
      const hitNode = this.findHitElementForStep({ captureStore, sessionId, cached, targetLabel: stepTarget, stepItem })
      const windowMeta = this.resolveWindowMetaForTarget({ captureStore, states, sessionId, targetLabel: stepTarget, cached })
      const stepOcrText = cached !== undefined
        && (isStepScreenTarget || doesCachedEntryMatchTarget(cached, stepTargetKey, stepTarget))
        ? cached.lastOcrText
        : undefined
      const stepName = stepItem.raw.name ?? hitNode?.name
      const stepAutoId = stepItem.raw.automationId ?? stepItem.raw.automation_id ?? hitNode?.automationId
      const risk = classifyObservationRisk({
        tier: 'control',
        rawTarget: stepTarget,
        actionKind: stepItem.raw.action,
        ...(stepName === undefined ? {} : { elementName: stepName }),
        ...(stepAutoId === undefined ? {} : { automationId: stepAutoId }),
        ...(stepOcrText === undefined ? {} : { ocrText: stepOcrText }),
        ...(windowMeta.windowTitle === undefined ? {} : { windowTitle: windowMeta.windowTitle }),
        ...(windowMeta.processName === undefined ? {} : { processName: windowMeta.processName }),
        ...(stepItem.raw.keys === undefined ? {} : { keys: stepItem.raw.keys }),
      })
      return { stepItem, hitNode, stepName, stepAutoId, windowMeta, stepOcrText, risk }
    })

    const r2Step = evaluatedSteps.find(item => item.risk.rule.tier === 'R2')
    const primaryEval = r2Step ?? evaluatedSteps[0]
    const topWindowMeta = primaryEval?.windowMeta
      ?? this.resolveWindowMetaForTarget({
        captureStore,
        states,
        sessionId,
        targetLabel: raw.target?.trim() || fallbackTargetLabel,
        cached,
      })
    const topOcrText = primaryEval?.stepOcrText
    const elementNode = primaryEval?.hitNode
    const rawName = r2Step?.stepName ?? raw.name ?? elementNode?.name
    const rawAutoId = r2Step?.stepAutoId ?? raw.automationId ?? raw.automation_id ?? elementNode?.automationId
    const rawKeys = r2Step?.stepItem.raw.keys
      ?? (raw.action === 'hotkey'
        ? raw.keys
        : (raw.action === 'batch' ? stepMeta.find(s => s.raw.action === 'hotkey')?.raw.keys : undefined))
    const aggregatedNames = evaluatedSteps.map(item => item.stepName ?? '').filter(Boolean).join(' ')
    const aggregatedAutoIds = evaluatedSteps.map(item => item.stepAutoId ?? '').filter(Boolean).join(' ')
    const lastShot = captureStore.getLastScreenshot(sessionId)
    const screenshotPng = lastShot?.png
    const screenshotGeometry = lastShot?.geometry ?? cached?.lastScreenshotGeometry
    return {
      riskInput: {
        actionKind: r2Step?.stepItem.raw.action ?? raw.action,
        ...(r2Step !== undefined ? { skillStepRiskTier: 'R2' as const } : {}),
        ...(aggregatedNames.length > 0 || rawName !== undefined
          ? { elementName: aggregatedNames.length > 0 ? aggregatedNames : (rawName ?? '') }
          : {}),
        ...(aggregatedAutoIds.length > 0 || rawAutoId !== undefined
          ? { automationId: aggregatedAutoIds.length > 0 ? aggregatedAutoIds : (rawAutoId ?? '') }
          : {}),
        ...(topOcrText === undefined ? {} : { ocrText: topOcrText }),
        ...(topWindowMeta.windowTitle === undefined ? {} : { windowTitle: topWindowMeta.windowTitle }),
        ...(topWindowMeta.processName === undefined ? {} : { processName: topWindowMeta.processName }),
        ...(rawKeys === undefined ? {} : { keys: rawKeys }),
      },
      actionSummary: `${raw.action}${rawName ? `「${rawName}」` : ''}`,
      ...(topWindowMeta.windowId === undefined ? {} : { windowId: topWindowMeta.windowId }),
      ...(topWindowMeta.pid === undefined ? {} : { pid: topWindowMeta.pid }),
      ...(topWindowMeta.exePath === undefined ? {} : { exePath: topWindowMeta.exePath }),
      ...(rawName === undefined ? {} : { controlName: rawName }),
      ...(elementNode?.bounds === undefined ? {} : { bounds: elementNode.bounds }),
      ...(topOcrText !== undefined
        ? { ocrOrUiaSnippet: topOcrText }
        : (rawName !== undefined ? { ocrOrUiaSnippet: rawName } : {})),
      ...(screenshotPng === undefined ? {} : { screenshotPng }),
      ...(screenshotGeometry === undefined ? {} : { screenshotGeometry }),
    }
  }
}
